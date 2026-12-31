// Local web server: serves the page, runs the agent, and waits for your approvals.
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openOrganizer, organizeFully, MODEL, PROMPT } from './organizer-agent.mjs';
import { mask } from './guardrails.mjs';
import { CHOICES, openMemory, openQuestions, resolvePreferences, withPreferences } from './preferences.mjs';
import { resetDemo } from './reset-demo.mjs';

const HOST = '127.0.0.1'; // this computer only
const PORT = 3000;

if (!process.env.GEMINI_API_KEY) {
  console.error('GEMINI_API_KEY was not found. Start with: node "--env-file=$HOME\\.env" server.mjs');
  process.exit(1);
}

const demo = join(import.meta.dirname, 'demo');
await mkdir(demo, { recursive: true });

// ---- What the page shows ----
const entries = new Map(); // id -> item on the page
const browsers = new Set(); // open connections to the page
const approvals = new Map(); // id -> function that answers a waiting approval
const questions = new Map(); // id -> function that answers a waiting question
let preferences = []; // what the "Saved preferences" list shows
let running = false;
let session;
let stopRequested = false;
let nextId = 0;

const send = (res, message) => res.write(`data: ${JSON.stringify(message)}\n\n`);
const broadcast = message => browsers.forEach(res => send(res, message));
function show(id, fields) {
  const entry = { ...entries.get(id), ...fields, id };
  entries.set(id, entry);
  broadcast({ type: 'entry', entry });
}
function setRunning(value) {
  running = value;
  broadcast({ type: 'running', running });
}

// ---- The agent ----
// A permanent folder, so saved preferences survive restarts.
const stateDir = join(import.meta.dirname, '.state');
let organizer, memory;
try {
  organizer = await openOrganizer({
    demo, stateDir,
    onResult: (context, result) => show(`call-${context.turnId}-${context.callId}`, result),
    // A file was blocked, redacted or flagged. Only its name and the reason, never its contents.
    report: ({ id, ...flag }) => {
      const key = `flag-${flag.sentAs ?? id}`;
      if (!entries.has(key)) show(key, { kind: 'flag', ...flag });
    },
  });
  memory = await openMemory(organizer.harness);
} catch (error) {
  console.error(`Could not start (${error.code ?? error.name}). Is the app already running in another terminal?`);
  await organizer?.harness.shutdown();
  process.exit(1);
}
const { harness, agent, files } = organizer;

async function refreshPreferences(usedTopics = []) {
  preferences = (await memory.list()).map(p => ({ ...p, label: CHOICES[p.topic].label, used: usedTopics.includes(p.topic) }));
  broadcast({ type: 'preferences', preferences });
}
await refreshPreferences();

function askQuestion(topic, question, options) {
  if (stopRequested) return Promise.resolve(null);
  const id = `question-${++nextId}`;
  show(id, { kind: 'question', question, options, status: 'waiting' });
  return new Promise(resolve => questions.set(id, choice => {
    questions.delete(id);
    show(id, choice ? { status: 'answered', choice } : { status: 'cancelled' });
    resolve(choice);
  }));
}

// Check saved preferences, ask about the rest, and return them for the request.
async function choosePreferences() {
  const usedTopics = [];
  const chosen = await resolvePreferences({
    topics: await openQuestions(files, demo), memory, ask: askQuestion,
    used: (topic, choice) => {
      usedTopics.push(topic);
      show(`used-${topic}`, { kind: 'used', text: `Used your saved preference for ${CHOICES[topic].label.toLowerCase()}: ${choice}` });
    },
  });
  await refreshPreferences(usedTopics);
  return chosen;
}

async function reset() {
  setRunning(true);
  entries.clear();
  broadcast({ type: 'reset' });
  try {
    const { moved, kept, created } = await resetDemo(demo);
    files.reset();
    show('run', { kind: 'note', text: `Demo reset: ${moved} files moved back, ${created} trip files added, ${kept} left in place. Saved preferences were kept.` });
  } catch (error) {
    console.error('Reset failed:', error.code ?? error.name);
    show('run', { kind: 'note', text: `Reset failed (${error.code ?? error.name}). Close any open demo files and try again.` });
  } finally {
    setRunning(false);
  }
}

// Which of your real files the hidden names in a proposed action refer to.
const realNames = args => Object.fromEntries(Object.entries(args ?? {})
  .map(([key, value]) => [key, files.describe(value)])
  .filter(([key, value]) => value !== args[key]));

const shortName = name => name.replace('__', '.');

function onEvent({ summary, event }) {
  if (summary?.type !== 'tool_started') return;
  const id = `call-${event.turn_id}-${summary.callId}`;
  // The tool may already have finished by the time this event is read.
  show(id, {
    kind: 'tool', tool: shortName(summary.qualifiedName ?? summary.tool),
    args: summary.arguments, real: realNames(summary.arguments), status: entries.get(id)?.status ?? 'requested',
  });
}

function askUser(request) {
  if (stopRequested) return Promise.resolve(false);
  const id = `approval-${++nextId}`;
  const tool = shortName(request.qualified_name ?? request.tool);
  show(id, { kind: 'approval', tool, args: request.arguments, real: realNames(request.arguments), status: 'waiting' });
  return new Promise(resolve => approvals.set(id, allowed => {
    approvals.delete(id);
    show(id, { status: allowed ? 'approved' : 'denied' });
    if (!allowed) {
      const match = [...entries.values()].find(e => e.kind === 'tool' && e.status === 'requested' &&
        e.tool === tool && JSON.stringify(e.args) === JSON.stringify(request.arguments));
      if (match) show(match.id, { status: 'denied' });
    }
    resolve(allowed);
  }));
}

async function organize() {
  stopRequested = false;
  entries.clear();
  files.reset();
  broadcast({ type: 'reset' });
  setRunning(true);
  show('run', { kind: 'note', text: 'Starting…' });
  try {
    const chosen = await choosePreferences();
    if (!chosen || stopRequested) { show('run', { text: 'Stopped.' }); return; }
    session = await agent.newSession({ workspace: demo, scratch: false });
    show('run', { text: `Working with ${MODEL}…` });
    const { result, left } = await organizeFully({ session, files, demo, prompt: withPreferences(PROMPT, chosen), ui: {
        approve: askUser,
        event: onEvent,
        text: value => { if (value) show('answer', { kind: 'answer', text: value }); },
      } });
    let text = `Run ${result.status}.`;
    if (stopRequested) text = 'Stopped.';
    else if (result.status !== 'completed') {
      const status = result.providerError?.httpStatus;
      if (status === 429) text += ' Gemini free-tier limit reached. Wait a minute and try again.';
      else if (status === 503) text += ' Gemini is busy. Try again shortly.';
      else if ([400, 401, 403].includes(status)) text += ' Gemini refused the request. Check the key in your .env file.';
      else if (status === 404) text += ` Model not found: ${MODEL}`;
      else text += ' ' + mask(JSON.stringify(result.providerError ?? result.limitReached ?? result.failure ?? ''));
    }
    if (left.length) text += ` Still unsorted: ${left.join(', ')}. Click Organize to try again.`;
    show('run', { text });
  } catch (error) {
    console.error('Run failed:', error.name);
    show('run', { text: `Something went wrong: ${mask(error.message)}` });
  } finally {
    for (const answer of [...approvals.values()]) answer(false);
    for (const answer of [...questions.values()]) answer(null);
    for (const entry of [...entries.values()]) {
      if (entry.status === 'requested') show(entry.id, { status: 'not run' });
    }
    setRunning(false);
  }
}

// ---- The web server ----
const hosts = [`${HOST}:${PORT}`, `localhost:${PORT}`];

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1000) throw Error('Request too large');
  }
  return JSON.parse(body || '{}');
}

const server = createServer(async (req, res) => {
  const reply = (status, body = '') => { res.writeHead(status); res.end(body); };
  try {
    // Refuse requests that other websites try to send through your browser.
    if (!hosts.includes(req.headers.host)) return reply(403);
    if (req.method === 'POST' && req.headers.origin !== `http://${req.headers.host}`) return reply(403);

    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(await readFile(join(import.meta.dirname, 'index.html')));
    }
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      send(res, { type: 'reset' });
      for (const entry of entries.values()) send(res, { type: 'entry', entry });
      send(res, { type: 'preferences', preferences });
      send(res, { type: 'running', running });
      browsers.add(res);
      req.on('close', () => browsers.delete(res));
      return;
    }
    if (req.method === 'POST' && req.url === '/organize') {
      if (running) return reply(409, 'Already running');
      organize();
      return reply(202);
    }
    if (req.method === 'POST' && req.url === '/approve') {
      const { id, allow } = await readJson(req);
      const answer = approvals.get(id);
      if (!answer) return reply(404);
      answer(allow === true);
      return reply(200);
    }
    if (req.method === 'POST' && req.url === '/answer') {
      const { id, choice } = await readJson(req);
      const answer = questions.get(id);
      if (!answer || !entries.get(id).options.includes(choice)) return reply(404);
      answer(choice);
      return reply(200);
    }
    if (req.method === 'POST' && req.url === '/forget') {
      const { topic } = await readJson(req);
      if (running) return reply(409, 'Wait for the run to finish');
      if (!Object.hasOwn(CHOICES, topic)) return reply(404);
      await memory.forget(topic);
      await refreshPreferences();
      return reply(200);
    }
    if (req.method === 'POST' && req.url === '/reset') {
      if (running) return reply(409, 'Wait for the run to finish');
      reset();
      return reply(202);
    }
    if (req.method === 'POST' && req.url === '/stop') {
      if (running) {
        stopRequested = true;
        for (const answer of [...approvals.values()]) answer(false);
        for (const answer of [...questions.values()]) answer(null);
        await session?.cancel().catch(() => {});
      }
      return reply(200);
    }
    reply(404);
  } catch (error) {
    console.error('Request failed:', error.name);
    if (!res.headersSent) reply(400);
  }
});

server.on('error', async error => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${PORT} is already in use. Is the app already running in another terminal?`
    : error.message);
  await harness.shutdown();
  process.exit(1);
});
server.listen(PORT, HOST, () => console.log(`Open http://localhost:${PORT} in your browser. Press Ctrl+C to stop.`));

process.once('SIGINT', async () => {
  await session?.cancel().catch(() => {});
  await harness.shutdown().catch(() => {});
  process.exit(0);
});
