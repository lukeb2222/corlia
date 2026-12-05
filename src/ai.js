// The Claude-powered part of the Corlia agent: deciding whether two homework
// items from different systems (Blackbaud vs Google Classroom) are the same
// assignment when the wording differs too much for simple rules to be sure.
//
// Only titles, class names, due dates and a short slice of each description
// are sent — never student names, emails or account tokens.
import Anthropic from '@anthropic-ai/sdk';

const MODEL = process.env.CORLIA_AI_MODEL || 'claude-opus-5-5';

export const aiEnabled = () =>
  process.env.CORLIA_AI !== 'off' && Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.CORLIA_AI === 'on');

let client = null;
const getClient = () => (client ??= new Anthropic());

const SYSTEM = `You help a homework-tracking app merge assignments that a school posted in two systems (Blackbaud and Google Classroom).
For each pair, decide whether both entries describe the SAME piece of student work.
- Teachers often word the same task differently, abbreviate class names ("AP Bio (2)" = "AP Biology – Period 2"), or post slightly different due times.
- Different numbered work (Problem Set 11 vs 12, Chapter 5 vs 6, Act I vs Act II) is NOT the same.
- A reading and the questions about that reading are different tasks unless the descriptions make clear they are one.
- If you are unsure, answer same_assignment=false with confidence "low": a duplicate is harmless, a wrongly hidden assignment is not.`;

const SCHEMA = {
  type: 'object',
  properties: {
    decisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          pair_id: { type: 'string' },
          same_assignment: { type: 'boolean' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          reason: { type: 'string' },
        },
        required: ['pair_id', 'same_assignment', 'confidence', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['decisions'],
  additionalProperties: false,
};

const view = (x) => ({
  system: x.source,
  title: x.title,
  class: x.course,
  due: x.dueAt,
  description: String(x.description || '').slice(0, 400),
});

/**
 * @param {{pairId:string, a:object, b:object}[]} pairs
 * @returns {Promise<Map<string,{same:boolean, reason:string}>|null>} null when AI is unavailable
 */
export async function judgeDuplicates(pairs) {
  if (!pairs.length || !aiEnabled()) return null;
  try {
    const response = await getClient().beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [
        {
          role: 'user',
          content: `Decide each pair:\n${JSON.stringify(pairs.map((p) => ({ pair_id: p.pairId, a: view(p.a), b: view(p.b) })), null, 1)}`,
        },
      ],
    });
    if (response.stop_reason !== 'end_turn') {
      console.warn(`[corlia-ai] no decision (stop_reason=${response.stop_reason})`);
      return null;
    }
    const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const { decisions } = JSON.parse(text);
    const out = new Map();
    for (const d of decisions) {
      out.set(d.pair_id, { same: d.same_assignment && d.confidence !== 'low', reason: d.reason });
    }
    return out;
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) console.warn('[corlia-ai] rate limited; keeping items separate this sync');
    else if (err instanceof Anthropic.AuthenticationError) console.warn('[corlia-ai] Anthropic credentials rejected; AI matching off');
    else if (err instanceof Anthropic.APIError) console.warn(`[corlia-ai] API error ${err.status}: ${err.message}`);
    else console.warn(`[corlia-ai] ${err.message}`);
    return null;
  }
}
