'use strict';

const { authorizeVault, readBody } = require('../lib/vault');

const MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const ENDPOINT = 'https://integrate.api.nvidia.com/v1/chat/completions';

function parseImageUrl(value) {
  if (!value) return null;
  if (typeof value !== 'string' || value.length > 2000) throw new TypeError('Invalid image URL.');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(url.hostname) ||
      /\.(?:local|internal|localhost|test|invalid|example)$/i.test(url.hostname)) {
    throw new TypeError('Enter a public HTTPS image URL.');
  }
  return url.href;
}

async function relayAnswer(upstream, res) {
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  const send = event => res.write(JSON.stringify(event) + '\n');
  res.flushHeaders();
  const decoder = new TextDecoder();
  let pending = '';
  let answered = false;
  let finished = false;

  function consume(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { finished = true; return; }
    const event = JSON.parse(data);
    if (event.error) throw new Error('NVIDIA stream failed');
    const choice = event.choices?.[0];
    if (typeof choice?.delta?.content === 'string' && choice.delta.content) {
      answered = true;
      send({ delta: choice.delta.content });
    }
    if (choice?.finish_reason) finished = true;
  }

  try {
    for await (const chunk of upstream.body) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      lines.forEach(consume);
      if (finished) break;
    }
    if (!finished && pending.trim()) consume(pending + decoder.decode());
    if (!answered) send({ error: 'NVIDIA did not return an answer. Try again.' });
    else if (!finished) send({ error: 'The response was interrupted. Try again.' });
    else send({ done: true });
  } catch (error) {
    console.error('[NVIDIA chat stream]', error.name);
    send({ error: 'The response was interrupted. Try again.' });
  } finally {
    res.end();
  }
}

module.exports = async function handler(req, res) {
  if (!authorizeVault(req, res, ['POST'])) return;
  let body, imageUrl;
  try {
    body = readBody(req);
    imageUrl = parseImageUrl(body.imageUrl);
  } catch (error) {
    return res.status(400).json({ error: 'Enter a valid request and a public HTTPS image URL if you include an image.' });
  }
  const { question, history, stream = false } = body;
  if (typeof question !== 'string' || !question.trim() || question.length > 4000) {
    return res.status(400).json({ error: 'Enter a question up to 4,000 characters.' });
  }
  const key = process.env.NVIDIA_API_KEY;
  if (!key) return res.status(503).json({ error: 'Set NVIDIA_API_KEY on the server to enable chat.' });

  const messages = (Array.isArray(history) ? history : []).slice(-10)
    .filter(turn => turn && ['user', 'assistant', 'bot'].includes(turn.role) && typeof turn.text === 'string')
    .map(turn => ({ role: turn.role === 'user' ? 'user' : 'assistant', content: turn.text.slice(0, 4000) }));
  const content = [{ type: 'text', text: question.trim() }];
  if (imageUrl) content.push({ type: 'image_url', image_url: { url: imageUrl } });
  messages.push({ role: 'user', content });

  try {
    const upstream = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        Accept: stream === true ? 'text/event-stream' : 'application/json'
      },
      body: JSON.stringify({
        model: MODEL, stream: stream === true, messages,
        temperature: 1, top_p: 0.95, seed: 42,
        max_tokens: 4096, chat_template_kwargs: { enable_thinking: true }
      }),
      signal: AbortSignal.timeout(50000)
    });
    if (!upstream.ok) {
      console.error('[NVIDIA chat] HTTP', upstream.status);
      const error = upstream.status === 401 || upstream.status === 403
        ? 'NVIDIA rejected the API key or model access.' : 'NVIDIA could not answer right now. Try again.';
      return res.status(upstream.status === 429 ? 429 : 502).json({ error });
    }
    if (stream === true) return await relayAnswer(upstream, res);
    const data = await upstream.json();
    const answer = data?.choices?.[0]?.message?.content;
    if (!answer) return res.status(502).json({ error: 'NVIDIA did not return an answer.' });
    return res.status(200).json({ answer, sources: [], chunksUsed: 0 });
  } catch (error) {
    console.error('[NVIDIA chat]', error.code || error.name);
    return res.status(502).json({ error: 'Could not reach NVIDIA. Try again.' });
  }
};
