// Sorting preferences: the fixed list of questions, and saving them with the
// SDK's built-in memory tools.
//
// Only the exact answers listed here can ever be saved or used, so no key,
// personal detail, file content or file name can end up in a preference.
import { createServer } from 'node:http';

export const CHOICES = {
  trips: {
    label: 'Trips',
    question: 'You have both family trips and work trips. How should they be sorted?',
    options: {
      'Keep family trips and work trips in separate folders':
        'Put family trips in travel/family-trips/ and work trips in travel/work-trips/.',
      'Put all trips together in one folder':
        'Put all trips together in travel/, with no sub-folders for family or work.',
    },
  },
  receipts: {
    label: 'Trip receipts',
    question: 'Some receipts belong to a trip. Where should they go?',
    options: {
      'Keep all receipts together in one receipts folder':
        'Put every receipt, including trip receipts, in receipts/.',
      'Put each trip receipt in the same folder as its trip':
        'Put a receipt for a trip in the same folder as that trip. Other receipts go in receipts/.',
    },
  },
};
const summaryFor = topic => `sorting preference: ${topic}`;
const isValid = (topic, choice) => Object.hasOwn(CHOICES, topic) && Object.hasOwn(CHOICES[topic].options, choice);

export const MEMORY_SCOPE = 'file-organizer/sorting-preferences';
export const MEMORY_PORT = 47113; // the runtime expects the same address after a restart

// A tiny scripted "model" on this computer. `script` returns text or tool calls.
export async function scriptedModel(script, port = 0) {
  let id = 0;
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const step = script(JSON.parse(raw), raw);
      const delta = typeof step === 'string' ? { role: 'assistant', content: step }
        : { role: 'assistant', tool_calls: step.map(([name, args], index) => ({ index, id: `local_${Date.now()}_${++id}`,
            type: 'function', function: { name, arguments: JSON.stringify(args) } })) };
      const chunk = (d, finish) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk',
        created: 0, model: 'local', choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      chunk(delta, null);
      chunk({}, typeof step === 'string' ? 'stop' : 'tool_calls');
      res.end('data: [DONE]\n\n');
    } catch { res.writeHead(400).end(); }
  });
  await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));
  server.unref(); // never keeps the app running by itself
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

// The SDK only lets a model call its memory tools. So the app uses its own
// scripted local one for them. Nothing here is ever sent to Gemini.
export async function openMemory(harness, { port = MEMORY_PORT } = {}) {
  let result;
  const local = await scriptedModel(body => {
    const last = body.messages.at(-1);
    const text = typeof last.content === 'string' ? last.content : last.content.map(part => part.text ?? '').join('');
    if (last.role === 'tool') { result = JSON.parse(text); return 'done'; }
    const { tool, args } = JSON.parse(text);
    return [[tool, args]];
  }, port);

  await harness.setModelProvider({ name: 'LocalMemory', api: 'chat-completions', baseUrl: `http://127.0.0.1:${local.port}/v1` });
  const clerk = harness.createAgent({
    name: 'preference-clerk-v1',
    instructions: 'Store and look up sorting preferences.',
    defaultModel: { provider: 'LocalMemory', name: 'local' },
    tools: [], planning: false, scheduling: false,
    memory: true, memoryScope: MEMORY_SCOPE, // shared by every session
    builtinTools: { askUser: false, readHistory: false },
    approvals: { mode: 'never' }, // only fixed values reach these calls
  });
  await clerk.ready();

  // One memory call at a time.
  let queue = Promise.resolve();
  const raw = (tool, args) => {
    const next = queue.then(async () => {
      result = undefined;
      const session = await clerk.newSession();
      const run = await session.run(JSON.stringify({ tool, args }));
      if (run.status !== 'completed' || !result || result.error || result.isError) throw Error('Memory is unavailable');
      return result;
    });
    queue = next.catch(() => {});
    return next;
  };

  const stored = async () => (await raw('memory_search', { query: 'sorting preference', limit: 20 })).memories;
  const topicOf = entry => Object.keys(CHOICES).find(topic => summaryFor(topic) === entry.summary);

  return {
    raw, port: local.port, close: local.close,
    // Anything that is not one of the listed answers is ignored.
    async list() {
      const found = new Map();
      for (const entry of await stored()) {
        const topic = topicOf(entry);
        if (topic && isValid(topic, entry.excerpt)) found.set(topic, entry.excerpt);
      }
      return Object.keys(CHOICES).filter(t => found.has(t)).map(topic => ({ topic, choice: found.get(topic) }));
    },
    async forget(topic) {
      for (const entry of await stored()) {
        if (topicOf(entry) === topic)
          await raw('memory_forget', { id: entry.id, expected_revision: entry.revision });
      }
    },
    async save(topic, choice) {
      if (!isValid(topic, choice)) throw Error('Not a sorting preference');
      await this.forget(topic);
      await raw('memory_remember', { summary: summaryFor(topic), content: choice });
    },
  };
}

// Which questions make sense for these files? Decided locally. Only ordinary
// files are looked at: never blocked, confidential or "needs review" ones.
export async function openQuestions(files, demo) {
  const context = { signal: new AbortController().signal, workspace: demo, progress: async () => {} };
  const call = (name, path) => files.toolset.tools[name].execute({ path }, context);
  const texts = [];
  async function walk(path, depth) {
    const listing = await call('list_files', path);
    if (!Array.isArray(listing)) return;
    for (const entry of listing) {
      if (entry.status) continue;
      const child = path === '.' ? entry.name : `${path}/${entry.name}`;
      if (entry.directory) { if (depth < 4) await walk(child, depth + 1); }
      else texts.push((await call('read_file', child)).text ?? '');
    }
  }
  await walk('.', 0);

  const trips = texts.filter(t => /\btrips?\b|itinerary/i.test(t));
  const family = trips.some(t => /\b(family|kids?|children)\b/i.test(t));
  const work = trips.some(t => /\b(work|client|conference|business)\b/i.test(t));
  const tripReceipt = trips.some(t => /\breceipt\b/i.test(t));
  return [family && work && 'trips', tripReceipt && 'receipts'].filter(Boolean);
}

// Use saved preferences first; ask (at most two questions) only for the rest.
// `ask` returns the chosen option, or null if the user stopped.
export async function resolvePreferences({ topics, memory, ask, used = () => {} }) {
  const saved = new Map((await memory.list()).map(p => [p.topic, p.choice]));
  const chosen = [];
  for (const topic of topics.slice(0, 2)) {
    let choice = saved.get(topic);
    if (choice) used(topic, choice);
    else {
      choice = await ask(topic, CHOICES[topic].question, Object.keys(CHOICES[topic].options));
      if (!choice) return null;
      await memory.save(topic, choice);
    }
    chosen.push({ topic, choice });
  }
  return chosen;
}

// The text added to the request. It is built only from the fixed list above.
export function withPreferences(prompt, chosen) {
  const rules = chosen.filter(p => isValid(p.topic, p.choice)).map(p => `- ${CHOICES[p.topic].options[p.choice]}`);
  return rules.length ? `${prompt}\nFollow my sorting preferences:\n${rules.join('\n')}` : prompt;
}
