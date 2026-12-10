// Probe the same model route and response mode as receipt extraction.
const { BOOKS_LLM_BASE_URL: base, BOOKS_LLM_API_KEY: key, BOOKS_LLM_MODEL: model } = process.env;
if (!base || !key || !model) {
  console.error('AI extraction is disconnected.');
  process.exit(1);
}

try {
  const response = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      model,
      temperature: 0,
      reasoning_effort: 'none',
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: 'Return the JSON object {"booksProbe":"ok"}.' }],
    }),
  });
  if (!response.ok) {
    console.error('AI provider check returned HTTP ' + response.status + '.');
    process.exit(1);
  }
  const body = await response.json();
  if (JSON.parse(body.choices[0].message.content).booksProbe !== 'ok') throw new Error();
  console.log('LiteLLM provider check passed.');
} catch {
  console.error('AI provider check failed. Check provider access, quota and gateway availability.');
  process.exitCode = 1;
}
