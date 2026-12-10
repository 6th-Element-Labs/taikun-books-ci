import type { Knex } from 'knex';

const workflowColumn = "coalesce(workflow, 'document-extraction')";
const usageColumns = [
  'count(*) as calls',
  'coalesce(sum(tokens), 0) as tokens',
  'count(tokens) as callsWithTokens',
  "sum(case when costSource = 'litellm' then cast(cost as real) end) as costUsd",
  "count(case when costSource = 'litellm' then cost end) as pricedCalls",
  "count(case when outcome not in ('extracted', 'needs_fix') then 1 end) as failedCalls",
  'round(avg(latencyMs)) as averageLatencyMs',
].join(', ');

export async function modelUsage(db: Knex, days: string, offset: number) {
  const limit = 25;
  const until = new Date();
  const since = days === 'all' ? null : new Date(until.getTime() - Number(days) * 86_400_000).toISOString();
  const selected = db('TBLlmCall').where('created', '<=', until.toISOString());
  if (since) selected.where('created', '>=', since);
  const totals = await selected.clone().select(db.raw(usageColumns)).first();
  const workflows = await selected.clone()
    .select(db.raw(workflowColumn + ' as workflow, ' + usageColumns))
    .groupByRaw(workflowColumn).orderBy('calls', 'desc').orderBy('workflow');
  const recent = await selected.clone().select(
    'id', 'runId', db.raw(workflowColumn + ' as workflow'),
    'created', 'model', 'tokens', 'outcome', 'latencyMs',
    db.raw("case when costSource = 'litellm' then cast(cost as real) end as costUsd"),
  ).orderBy('created', 'desc').orderBy('id', 'desc').limit(limit).offset(offset);
  return { since, until: until.toISOString(), totals, workflows, recent, offset, limit };
}
