import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAiClient } from '../src/services/ai.js';
import { startTestServer } from './helpers.js';

const IMG = 'https://pbs.twimg.com/media/abc?format=jpg&name=small';

test('/prompt envía las imágenes al proveedor solo en ese mensaje', async (t) => {
  const srv = await startTestServer();
  t.after(srv.close);
  const res = await srv.request('/prompt', { method: 'POST', body: { idChat: 'c1', prompt: 'tuit', images: [IMG] } });
  assert.equal(res.status, 200);
  const sent = srv.ai.calls[0].at(-1);
  assert.equal(sent.content[0].text, 'tuit');
  assert.equal(sent.content[1].image_url.url, IMG);
  // En el historial se guarda solo el texto.
  assert.deepEqual((await res.json()).chatHistory[0], { role: 'user', content: 'tuit' });

  await srv.request('/prompt', { method: 'POST', body: { idChat: 'c1', prompt: '¿y?' } });
  assert.ok(srv.ai.calls[1].every((message) => typeof message.content === 'string'));
});

test('/prompt rechaza imágenes que no son https o demasiadas', async (t) => {
  const srv = await startTestServer();
  t.after(srv.close);
  const bad = await srv.request('/prompt', { method: 'POST', body: { idChat: 'c1', prompt: 'x', images: ['http://a.com/i.png'] } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'INVALID_IMAGES');
  const many = await srv.request('/prompt', { method: 'POST', body: { idChat: 'c2', prompt: 'x', images: Array(5).fill(IMG) } });
  assert.equal(many.status, 400);
});

test('la caché de respuestas distingue el mismo texto con imágenes distintas', async (t) => {
  const srv = await startTestServer();
  t.after(srv.close);
  await srv.request('/prompt', { method: 'POST', body: { idChat: 'c1', prompt: 'igual', images: [IMG] } });
  await srv.request('/prompt', { method: 'POST', body: { idChat: 'c2', prompt: 'igual' } });
  assert.equal(srv.ai.calls.length, 2);
});

test('si el proveedor rechaza las imágenes (400), reintenta solo con el texto', async (t) => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      bodies.push(JSON.parse(data));
      res.setHeader('Content-Type', 'application/json');
      if (bodies.length === 1) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: { message: 'This model does not support image' } }));
      }
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const ai = createAiClient({
    provider: 'deepseek', model: '', vision: true, maxTokens: 100, timeoutMs: 5000, keys: { deepseek: 'k' },
    baseUrl: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
  });
  const reply = await ai.chat([{ role: 'user', content: [{ type: 'text', text: 'hola' }, { type: 'image_url', image_url: { url: IMG } }] }]);
  assert.equal(reply, 'ok');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].messages[0].content, 'hola');
  assert.equal(bodies[1].model, 'deepseek-flash');
});

test('los resúmenes de tuits se reutilizan por id aunque cambie el texto', async (t) => {
  const srv = await startTestServer();
  t.after(srv.close);
  const ask = (idChat, prompt, cacheId) => srv.request('/prompt', { method: 'POST', body: { idChat, prompt, cacheId } });
  await ask('c1', 'tuit con 10 me gusta', 'tweet:123');
  const second = await (await ask('c2', 'tuit con 12 me gusta', 'tweet:123')).json();
  assert.equal(srv.ai.calls.length, 1);
  assert.equal(second.usage.cacheHits, 1);
  // Se guarda el texto nuevo como pregunta de esta conversación.
  assert.equal(second.chatHistory[0].content, 'tuit con 12 me gusta');
  await ask('c3', 'otro tuit', 'tweet:456');
  assert.equal(srv.ai.calls.length, 2);
  const bad = await ask('c4', 'x', 'article:1');
  assert.equal(bad.status, 400);
});

test('la caché de tuits caduca según TWEET_CACHE_TTL_MINUTES', async (t) => {
  const { testConfig } = await import('./helpers.js');
  const config = testConfig();
  config.retention.tweetCacheTtlMinutes = 0;
  const srv = await startTestServer({ config });
  t.after(srv.close);
  await srv.request('/prompt', { method: 'POST', body: { idChat: 'c1', prompt: 'a', cacheId: 'tweet:1' } });
  await srv.request('/prompt', { method: 'POST', body: { idChat: 'c2', prompt: 'a', cacheId: 'tweet:1' } });
  assert.equal(srv.ai.calls.length, 2);
});
