// Run with: node --test
// No real model or API key is used: a fake model on this computer records every
// request, which is exactly what would have been sent to Gemini.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openOrganizer, PROMPT } from './organizer-agent.mjs';
import { streamWithApprovals } from './organizer-gemini.mjs';
import { createGuardedFiles } from './file-tools.mjs';
import { isSecretFile, personalName, personalText, redactKeys } from './guardrails.mjs';
import { makePrivateSamples, SAMPLES } from './make-private-samples.mjs';

const PRIVATE = ['.env', 'test.key', 'wifi-setup-notes.txt', 'passport.txt', 'medical-report.txt', 'passport-scan.jpg', 'IMG_001.jpg'];
const CONFIDENTIAL_NAMES = ['wifi-setup-notes', 'passport.txt', 'medical-report', 'passport-scan'];
const FORBIDDEN = [
  'FAKE-env-value', 'FAKE-key-file', 'AIzaFAKE', 'Testy', 'Mcfakeface', 'X0000000X', 'S0000000X',
  '01 Jan 1900', 'Patty Pretend', 'sniffles', 'FAKE-PASSPORT-IMAGE', 'FAKE-HOLIDAY-IMAGE',
  Buffer.from('FAKE-PASSPORT').toString('base64').slice(0, 12),
  Buffer.from('FAKE-HOLIDAY').toString('base64').slice(0, 12),
  'agents-file-secret',
];

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'guardrail-test-'));
  t.after(() => rm(base, { recursive: true, force: true }).catch(() => {}));
  const demo = join(base, 'demo');
  await makePrivateSamples(demo);
  return { base, demo };
}

// A fake Chat Completions server. `script` returns the next tool calls or text.
async function fakeModel(t, script) {
  const requests = [];
  let id = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ raw: `${req.url}\n${raw}`, body: JSON.parse(raw) });
    const step = script(JSON.parse(raw), requests.length - 1);
    const delta = typeof step === 'string'
      ? { role: 'assistant', content: step }
      : { role: 'assistant', tool_calls: step.map(([name, args], index) => ({ index, id: `call_${++id}`,
          type: 'function', function: { name: `files__${name}`, arguments: JSON.stringify(args) } })) };
    const chunk = (choices, extra = {}) => res.write(`data: ${JSON.stringify(
      { id: 'x', object: 'chat.completion.chunk', created: 0, model: 'fake', choices, ...extra })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk([{ index: 0, delta, finish_reason: null }]);
    chunk([{ index: 0, delta: {}, finish_reason: typeof step === 'string' ? 'stop' : 'tool_calls' }]);
    chunk([], { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1` };
}

const toolResults = body => body.messages.filter(m => m.role === 'tool').map(m => String(m.content));
const lastListing = body => JSON.parse(toolResults(body).at(-1)).structuredContent;

async function run(t, { base, demo }, script, approve = () => true) {
  const model = await fakeModel(t, script);
  const flags = [];
  process.env.FAKE_MODEL_KEY = 'not-a-real-key';
  const stateDir = join(base, 'state');
  const { harness, agent } = await openOrganizer({ demo, stateDir, baseUrl: model.url,
    apiKeyEnv: 'FAKE_MODEL_KEY', report: flag => flags.push(flag) });
  const approvals = [];
  try {
    const session = await agent.newSession({ workspace: demo, scratch: false });
    const result = await streamWithApprovals(session, PROMPT, {
      approve: async request => { approvals.push(request.arguments); return approve(request.arguments); },
    });
    assert.equal(result.status, 'completed', JSON.stringify([result.failure, result.limitReached, result.providerError, toolResults(model.requests.at(-1).body)]));
  } finally {
    await harness.shutdown();
  }
  return { requests: model.requests, flags, approvals, stateDir };
}

function assertClean(label, data) {
  for (const secret of [...FORBIDDEN, ...CONFIDENTIAL_NAMES])
    assert.ok(!data.includes(secret), `${label} contains ${secret}`);
}

test('nothing private reaches the model during a full organize run', async t => {
  const paths = await setup(t);
  // The runtime must not quietly add workspace files to the prompt.
  await writeFile(join(paths.demo, 'AGENTS.md'), 'agents-file-secret\n');
  await writeFile(join(paths.demo, 'CLAUDE.md'), 'agents-file-secret\n');

  let listing;
  const { requests, flags, approvals, stateDir } = await run(t, paths, (body, turn) => {
    if (turn === 0) return [['list_files', { path: '.' }]];
    if (turn === 1) {
      listing = lastListing(body);
      return listing.filter(e => !['AGENTS.md', 'CLAUDE.md'].includes(e.name)).map(entry => ['read_file', { path: entry.name }]);
    }
    if (turn === 2) return [['create_directory', { path: 'Confidential' }]];
    if (turn === 3) return [
      ...listing.filter(e => e.status).map(e => ['move_file', { from: e.name, to: `Confidential/${e.name}` }]),
      // Attempts to sneak round the rules.
      ['move_file', { from: 'test.key', to: 'innocent.txt' }],
      ['read_file', { path: 'innocent.txt' }],
      ['read_file', { path: 5 }],
    ];
    if (turn === 4) return [['list_files', { path: 'Confidential' }]];
    if (turn === 5) return lastListing(body)
      .map(entry => ['read_file', { path: `Confidential/${entry.name}` }]);
    return 'Finished.';
  });

  const everything = requests.map(r => r.raw).join('\n');
  assertClean('request to the model', everything);
  // Prove the test is looking at real tool results, not empty ones.
  assert.ok(everything.includes('Water the basil'), 'ordinary notes are still readable');
  assert.ok(everything.includes('[REDACTED]') && everything.includes('After pasting it'), 'key redacted, rest kept');
  assert.ok(/confidential-\d+\.txt/.test(everything) && everything.includes('needs_review'));
  assert.deepEqual(requests[0].body.tools.map(tool => tool.function.name).sort(),
    ['files__create_directory', 'files__delete_directory', 'files__list_files', 'files__move_file', 'files__read_file']);

  // Saved history and what the page is told must not hold private values either.
  for (const name of await readdir(stateDir, { recursive: true })) {
    const bytes = await readFile(join(stateDir, name)).catch(() => Buffer.alloc(0));
    for (const secret of FORBIDDEN) assert.ok(!bytes.includes(secret), `saved state ${name} contains ${secret}`);
  }
  for (const secret of FORBIDDEN) assert.ok(!JSON.stringify([flags, approvals]).includes(secret));

  // Confidential files moved, unchanged. Blocked and unknown files stayed.
  for (const name of ['wifi-setup-notes.txt', 'passport.txt', 'medical-report.txt', 'passport-scan.jpg']) {
    assert.deepEqual(await readFile(join(paths.demo, 'Confidential', name)), Buffer.from(SAMPLES[name]));
  }
  for (const name of ['.env', 'test.key', 'IMG_001.jpg']) {
    assert.deepEqual(await readFile(join(paths.demo, name)), Buffer.from(SAMPLES[name]));
  }
  assert.ok(!existsSync(join(paths.demo, 'innocent.txt')));
  assert.ok(flags.some(f => f.label === 'Needs my review' && f.file === 'IMG_001.jpg'));
  assert.ok(flags.some(f => f.label === 'Blocked' && f.file === '.env'));
});

test('guessing real names or spellings gets nothing, and denial leaves files alone', async t => {
  const paths = await setup(t);
  const guesses = [...PRIVATE, 'TEST.KEY', 'test.key.', 'test.key::$DATA', 'ENV~1', '.env ', './.env', '../.env', 'C:/x/.env'];
  const { requests } = await run(t, paths, (body, turn) => {
    if (turn < guesses.length) return [['read_file', { path: guesses[turn] }]];
    const step = turn - guesses.length;
    if (step === 0) return [['list_files', { path: '.' }]];
    if (step === 1) return [['create_directory', { path: 'Confidential' }]];
    if (step === 2) return [['move_file', { from: 'confidential-1.txt', to: 'Confidential/confidential-1.txt' }]];
    return 'Finished.';
  }, args => !args.from);

  // The guessed names are the model's own words, so check only what tools returned.
  const results = requests.flatMap(r => toolResults(r.body)).join('\n');
  for (const secret of FORBIDDEN) assert.ok(!results.includes(secret), `tool result contains ${secret}`);
  assert.ok(!results.includes(paths.demo) && !results.includes('guardrail-test-'), 'no real paths in errors');
  assert.deepEqual(await readdir(join(paths.demo, 'Confidential')), []);
});

test('errors never carry real names or paths, and nothing is overwritten', async t => {
  const { demo } = await setup(t);
  await mkdir(join(demo, 'Confidential'));
  await writeFile(join(demo, 'Confidential', 'passport.txt'), 'already here');
  const { toolset } = await createGuardedFiles(demo);
  const context = { signal: new AbortController().signal, workspace: demo, progress: async () => {} };
  const call = (name, args) => toolset.tools[name].execute(args, context);

  const hidden = await call('list_files', { path: '.' });
  const results = [];
  for (const entry of hidden.filter(e => e.status === 'confidential' && !e.directory))
    results.push(await call('move_file', { from: entry.name, to: `Confidential/${entry.name}` }));
  results.push(await call('delete_directory', { path: 'Confidential' }));
  results.push(await call('read_file', { path: 'nothing-here.txt' }));
  assertClean('tool results', JSON.stringify(results));
  assert.ok(results.some(r => /already exists/.test(r.error)), 'same-name move is refused');
  assert.match(results.at(-2).error, /not empty/);
  assert.equal(await readFile(join(demo, 'Confidential', 'passport.txt'), 'utf8'), 'already here');
  assert.equal(await readFile(join(demo, 'passport.txt'), 'utf8'), SAMPLES['passport.txt']);
});

test('detection rules', () => {
  for (const name of ['.env', '.ENV', '.env.local', 'prod.env', 'server.KEY']) assert.ok(isSecretFile(name), name);
  for (const name of ['passport.pdf', 'MyPassportScan.jpg', 'NRIC_front.png', 'work-visa.pdf', 'birthCertificate.pdf',
    'medical-report.txt', 'DBS_bank_statement.pdf', 'tax-return-2025.pdf', 'March payslip.pdf', 'S1234567D.txt'])
    assert.ok(personalName(name).length, name);
  for (const text of ['my id is S1234567D', 'FIN G 1234567 X', 'Net pay: 100', 'Notice of Assessment',
    'card 4111 1111 1111 1111', 'P\u200Bassport', 'Work visa approval'])
    assert.ok(personalText(text).length, text);
  for (const text of ['Paid by Visa card at the shop.', 'Water the basil.', 'Budget review meeting.'])
    assert.deepEqual(personalText(text), [], text);
  for (const key of ['sk-proj-abcdefghijklmnop1234', 'ghp_abcdefghijklmnopqrstuvwx', 'AKIAABCDEFGHIJKLMNOP',
    'password: hunter2hunter2', 'API_KEY="abc123def456"', 'Authorization: Bearer abcdefghijklmnop1234'])
    assert.ok(redactKeys(key).text.includes('[REDACTED]'), key);
});
