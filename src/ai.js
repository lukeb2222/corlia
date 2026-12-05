// The Claude-powered part of the Corlia agent: deciding whether two homework
// items from different systems (Blackbaud vs Google Classroom) are the same
// assignment when the wording differs too much for simple rules to be sure.
//
// Only titles, class names, due dates and a short slice of each description
// are sent — never student names, emails or account tokens.
import Anthropic from '@anthropic-ai/sdk';

import { judgeWith, DEFAULT_MODEL } from './aiCore.js';

const MODEL = process.env.CORLIA_AI_MODEL || DEFAULT_MODEL;

export const aiEnabled = () =>
  process.env.CORLIA_AI !== 'off' && Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.CORLIA_AI === 'on');

let client = null;
const getClient = () => (client ??= new Anthropic());

/**
 * @param {{pairId:string, a:object, b:object}[]} pairs
 * @returns {Promise<Map<string,{same:boolean, reason:string}>|null>} null when AI is unavailable
 */
export async function judgeDuplicates(pairs) {
  if (!pairs.length || !aiEnabled()) return null;
  try {
    return await judgeWith(getClient(), pairs, { model: MODEL });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) console.warn('[corlia-ai] rate limited; keeping items separate this sync');
    else if (err instanceof Anthropic.AuthenticationError) console.warn('[corlia-ai] Anthropic credentials rejected; AI matching off');
    else if (err instanceof Anthropic.APIError) console.warn(`[corlia-ai] API error ${err.status}: ${err.message}`);
    else console.warn(`[corlia-ai] ${err.message}`);
    return null;
  }
}
