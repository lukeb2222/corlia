// Prompt, schema and request for Claude's duplicate judgement. No server
// dependencies: the caller passes an Anthropic client (shared with the static edition).

export const DEFAULT_MODEL = 'claude-opus-5-5';

const SYSTEM = `You help a homework-tracking app merge assignments that a school posted in two systems (Blackbaud and Google Classroom).
For each pair, decide whether both entries describe the SAME piece of student work.
- Teachers often word the same task differently, abbreviate class names ("AP Bio (2)" = "AP Biology – Period 2"), or post slightly different due times.
- Different numbered work (Problem Set 11 vs 12, Chapter 5 vs 6, Act I vs Act II) is NOT the same.
- A reading and the questions about that reading are different tasks unless the descriptions make clear they are one.
- Blackbaud entries are often only placeholders that point to Google Classroom: "Check GC", "HW on Google Classroom", "see Classroom", or just "Math homework". When such a placeholder and a specific Classroom assignment are for the same subject on the same day, they ARE the same work (for example "Check GC" in "Math 6 - A" and "pp. 97-103" in "6th Grade Math"). Class names may differ between systems ("Pre-Algebra" can be the Math class).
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
 * @returns {Promise<Map<string,{same:boolean, reason:string}>|null>} null when no decision came back
 */
export async function judgeWith(client, pairs, { model = DEFAULT_MODEL } = {}) {
  if (!pairs.length) return null;
  const response = await client.beta.messages.create({
    model,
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
}
