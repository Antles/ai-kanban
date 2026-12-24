// What a browser or a terminal on someone's machine would do, for `npm run proof`: takes a request per line on stdin and prints each
// answer as a line. {id, url, method, headers, body} → {id, status, cookie, text}; with listen: true, {id, event} for each live update.
import readline from 'node:readline';

const say = (out) => console.log(JSON.stringify(out));

async function listen({ id, url, headers }) {
  const res = await fetch(url, { headers });
  say({ id, status: res.status });
  let rest = '';
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    const parts = (rest + chunk).split('\n\n');
    rest = parts.pop();
    for (const event of parts) if (/^data:/m.test(event)) say({ id, event });
  }
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, url, method = 'GET', headers = {}, body, listen: stay } = JSON.parse(line);
  const trouble = (err) => say({ id, status: 0, text: `${err.message}${err.cause ? `: ${err.cause.message}` : ''}` });
  if (stay) listen({ id, url, headers }).then(() => say({ id, ended: true }), () => say({ id, ended: true }));
  else {
    fetch(url, { method, headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }) })
      .then(async (res) => say({ id, status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], text: await res.text() }))
      .catch(trouble);
  }
}
