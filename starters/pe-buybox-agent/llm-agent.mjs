import { anthropicTools, dispatchToolCall, openaiTools, vercelAiTools } from 'dealport/tools';
import { formatUsd } from '../../shared/args.mjs';

const OWNER_TOOLS = new Set(['find_owner', 'find_contact', 'resolve_llc_owner']);

const ESTIMATED_MAX_TOOL_COST_USD = {
  balance: 0,
  preview_companies: 0,
  list_blocklist: 0,
  annotate_companies: 0,
  get_record_evidence: 0,
  search_companies: 0.01,
  get_record: 0.01,
  fetch_company_pages: 0.01,
  find_owner: 0.09,
  find_contact: 0.09,
  resolve_llc_owner: 0.09,
  research_company: 0.5,
};

const ALLOWED_BUYBOX_TOOLS = new Set([
  'balance',
  'preview_companies',
  'list_blocklist',
  'search_companies',
  'get_record',
  'get_record_evidence',
  'fetch_company_pages',
  'annotate_companies',
  'find_owner',
]);

/**
 * Builds OpenAI, Anthropic, and Vercel AI SDK tool definitions from `dealport/tools`,
 * scoping out Avery outreach mutations and gating owner-resolution tools unless unlocked.
 */
export function buildAgentTooling(client, { unlockOwners = false } = {}) {
  const filterAllowed = (name) => ALLOWED_BUYBOX_TOOLS.has(name) && (unlockOwners || !OWNER_TOOLS.has(name));

  const openaiChat = openaiTools({ includePaid: true, includeAveryMutations: false }).filter((t) =>
    filterAllowed(t.function.name)
  );
  const openaiResponses = openaiTools({
    format: 'responses',
    includePaid: true,
    includeAveryMutations: false,
  }).filter((t) => filterAllowed(t.name));
  const anthropic = anthropicTools({ includePaid: true, includeAveryMutations: false }).filter((t) =>
    filterAllowed(t.name)
  );

  const rawVercelMap = vercelAiTools(client, { includePaid: true, includeAveryMutations: false });
  const vercelMap = {};
  for (const [name, entry] of Object.entries(rawVercelMap)) {
    if (filterAllowed(name)) {
      vercelMap[name] = entry;
    }
  }

  return {
    openaiChat,
    openaiResponses,
    anthropic,
    vercelAi: vercelMap,
  };
}

/**
 * Wraps `dispatchToolCall` with workspace blocklist anti-collision checks,
 * `--unlock-owners` opt-in enforcement, and `--max-usd` budget guardrails.
 */
export function createGuardedDispatcher(client, { budget, blocklistIndex, unlockOwners = false } = {}) {
  const knownCompanies = new Map();

  return async function guardedDispatch(name, rawArgs = {}) {
    const args = typeof rawArgs === 'string' ? (rawArgs.trim() ? JSON.parse(rawArgs) : {}) : { ...(rawArgs || {}) };

    if (OWNER_TOOLS.has(name)) {
      if (!unlockOwners) {
        return {
          blocked: true,
          reason: 'owners_locked',
          message: 'Pass --unlock-owners --max-usd <cap> to authorize verified owner lookups ($0.09 hit / $0.00 miss).',
          cost_usd: 0,
        };
      }
      if (budget.maxUsd === null) {
        throw new Error('Explicit --max-usd <cap> is required before calling find_owner.');
      }
    }

    const targetCompanyId = args.company_id ?? args.record_id ?? null;
    if (targetCompanyId && blocklistIndex && name !== 'list_blocklist') {
      const known = knownCompanies.get(String(targetCompanyId));
      const hit = blocklistIndex.match({
        companyId: targetCompanyId,
        domain: known?.website ?? args.domain,
        name: known?.name,
      });
      if (hit) {
        return {
          blocked: true,
          reason: `blocklist_${hit.reason}`,
          company_id: targetCompanyId,
          message: `Skipped blocklisted company (${hit.reason}).`,
          cost_usd: 0,
        };
      }
    }

    const unitEstimate = ESTIMATED_MAX_TOOL_COST_USD[name] ?? 0.01;
    const estimatedCost =
      name === 'search_companies'
        ? unitEstimate * Math.max(1, Number(args.limit || 5))
        : name === 'fetch_company_pages'
          ? unitEstimate * Math.max(1, (args.company_ids?.length || 0) + (args.domains?.length || 0) || 1)
          : unitEstimate;

    if (estimatedCost > 0 && !budget.canAfford(estimatedCost)) {
      return {
        blocked: true,
        reason: 'budget_cap_reached',
        message: `Halted ${name}: requires up to ${formatUsd(estimatedCost)}, remaining cap is ${formatUsd(budget.remainingUsd)}.`,
        cost_usd: 0,
      };
    }

    const response = await dispatchToolCall(client, name, args);

    if (name === 'search_companies' && Array.isArray(response?.data)) {
      for (const co of response.data) {
        if (co?.id) knownCompanies.set(String(co.id), co);
      }
    }

    let actualCost = 0;
    if (typeof response?.cost_usd === 'number') {
      actualCost = response.cost_usd;
    } else if (typeof response?.data?.cost_usd === 'number') {
      actualCost = response.data.cost_usd;
    } else if (name === 'search_companies' && Array.isArray(response?.data)) {
      actualCost = Number((response.data.length * 0.01).toFixed(4));
    }

    budget.record(name, actualCost, { tool_args: args });
    return response;
  };
}

/**
 * Runs an autonomous multi-turn LLM tool-calling buy-box session over OpenAI Chat Completions
 * or Anthropic Messages API using `dealport/tools`.
 */
export async function runAutonomousLlmBuyboxLoop({
  client,
  playbook,
  filters,
  projectName,
  unlockOwners = false,
  budget,
  blocklistIndex,
  provider,
  apiKey,
  model,
  llmBaseUrl,
  maxTurns = 10,
  fetchImpl = globalThis.fetch,
}) {
  const activeProvider =
    provider || (process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY ? 'anthropic' : 'openai');
  const resolvedKey =
    apiKey || (activeProvider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY);

  if (!resolvedKey) {
    throw new Error(
      `Missing LLM API key for autonomous mode (${activeProvider}). Set OPENAI_API_KEY or ANTHROPIC_API_KEY, or omit --mode llm to use deterministic Playbook scoring.`
    );
  }

  const tooling = buildAgentTooling(client, { unlockOwners });
  const dispatch = createGuardedDispatcher(client, { budget, blocklistIndex, unlockOwners });
  const toolTrace = [];

  const systemPrompt = [
    `You are a disciplined Dealport V4 PE & Search Fund origination agent executing Playbook "${playbook.name}".`,
    `Mandate: ${playbook.purpose}`,
    'Follow this exact sequence:',
    '1. Call preview_companies ($0.00) and list_blocklist ($0.00) if not already provided.',
    '2. Call search_companies with the buy-box filters, skipping any company in list_blocklist.',
    '3. For each non-blocklisted candidate, call get_record and fetch_company_pages, preserving primary filing URLs and fact basis (filed, observed, estimate).',
    `4. Score each candidate 0-100 against thresholds (${JSON.stringify(playbook.verdict_thresholds)}) and persist via annotate_companies into Project "${projectName}".`,
    unlockOwners
      ? `5. For priority or qualified candidates within the ${formatUsd(budget.maxUsd)} budget cap, call find_owner ($0.09 hit / $0.00 miss).`
      : '5. Do NOT call find_owner because --unlock-owners was not enabled.',
    '6. Return a final JSON object: {"summary": string, "candidates": [{"company_id": string, "name": string, "score": number, "verdict": "priority"|"qualified"|"watch"|"pass", "rationale": string, "citations": string[], "owner": object|null}]}.',
  ].join('\n');

  const userTask = JSON.stringify({
    filters,
    project_name: projectName,
    unlock_owners: unlockOwners,
    max_usd: budget.maxUsd,
    positive_keywords: playbook.positive_keywords,
    negative_keywords: playbook.negative_keywords,
  });

  if (activeProvider === 'anthropic') {
    const endpoint = `${(llmBaseUrl || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1').replace(/\/+$/, '')}/messages`;
    const messages = [{ role: 'user', content: userTask }];

    for (let turn = 0; turn < maxTurns; turn += 1) {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': resolvedKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514',
          max_tokens: 2048,
          system: systemPrompt,
          tools: tooling.anthropic,
          messages,
        }),
      });
      if (!res.ok) {
        throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
      }
      const payload = await res.json();
      messages.push({ role: 'assistant', content: payload.content });

      const toolUses = (payload.content || []).filter((block) => block.type === 'tool_use');
      if (toolUses.length === 0) {
        const textBlock = (payload.content || []).find((block) => block.type === 'text');
        return {
          provider: 'anthropic',
          turns: turn + 1,
          toolTrace,
          finalOutput: parseJsonFromModelText(textBlock?.text || ''),
        };
      }

      const toolResults = [];
      for (const call of toolUses) {
        const result = await dispatch(call.name, call.input);
        toolTrace.push({ name: call.name, args: call.input, result });
        toolResults.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: JSON.stringify(result),
        });
      }
      messages.push({ role: 'user', content: toolResults });
    }
    throw new Error(`Anthropic tool loop exceeded ${maxTurns} turns.`);
  }

  const endpoint = `${(llmBaseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`;
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userTask },
  ];

  for (let turn = 0; turn < maxTurns; turn += 1) {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resolvedKey}`,
      },
      body: JSON.stringify({
        model: model || process.env.OPENAI_MODEL || 'gpt-4.1-mini',
        tools: tooling.openaiChat,
        messages,
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI API error (${res.status}): ${await res.text()}`);
    }
    const payload = await res.json();
    const msg = payload.choices?.[0]?.message;
    if (!msg) {
      throw new Error('OpenAI response did not include a message choice.');
    }
    messages.push(msg);

    const toolCalls = msg.tool_calls || [];
    if (toolCalls.length === 0) {
      return {
        provider: 'openai',
        turns: turn + 1,
        toolTrace,
        finalOutput: parseJsonFromModelText(msg.content || ''),
      };
    }

    for (const tc of toolCalls) {
      const fnName = tc.function.name;
      const parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      const result = await dispatch(fnName, parsedArgs);
      toolTrace.push({ name: fnName, args: parsedArgs, result });
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(result),
      });
    }
  }

  throw new Error(`OpenAI tool loop exceeded ${maxTurns} turns.`);
}

function parseJsonFromModelText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { summary: '', candidates: [] };
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    return { summary: trimmed, candidates: [] };
  }
}
