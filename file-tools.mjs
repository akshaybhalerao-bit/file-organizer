import { lstat, realpath, readdir, readFile, mkdir, rmdir, link, unlink } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';
import { decodeText, isSecretFile, isTextType, mask, personalName, personalText, redactKeys } from './guardrails.mjs';

const CONFIDENTIAL = 'Confidential';
const MAX_BYTES = 65536;
const ALIAS = /^confidential-\d+(\.[a-z0-9]+)?$/i;

// An error whose message is safe to send to the model.
class Refused extends Error {}
// Other errors can contain real file names and paths, so only these are passed on.
const SAFE_ERRORS = {
  ENOENT: 'Not found.', EEXIST: 'A file or folder with that name already exists. Nothing was overwritten.',
  ENOTEMPTY: 'The folder is not empty.', ENOTDIR: 'That is not a folder.',
  EPERM: 'Permission denied.', EACCES: 'Permission denied.', EBUSY: 'The file is in use.',
};

// Application-level scope for an app-owned demo directory. This is not OS
// isolation: no other process should concurrently replace directory entries.
//
// Everything the model sees goes through here. It only ever gets "public" names:
// confidential files and folders are shown as confidential-1.txt and so on.
export async function createGuardedFiles(directory, { activity = () => {}, report = () => {} } = {}) {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw Error('Expected a directory');

  const aliases = new Map();   // real relative path -> alias
  const originals = new Map(); // alias -> real name
  const newFolders = new Set(); // folders the model created, so it knows their names
  let count = 0;
  const reset = () => { aliases.clear(); originals.clear(); newFolders.clear(); count = 0; };

  const full = rel => join(root, ...rel.split('/').filter(Boolean));
  const child = (rel, name) => rel ? `${rel}/${name}` : name;
  const inConfidential = rel => rel.split('/')[0].toLowerCase() === 'confidential';

  // Decide what one file or folder is. Secret files and images are never opened.
  async function inspect(rel, isDirectory) {
    const parts = rel.split('/');
    const name = parts.at(-1);
    const why = [];
    let personal = false;
    parts.forEach((part, i) => {
      if (newFolders.has(parts.slice(0, i + 1).join('/'))) return;
      const found = personalName(part);
      if (found.length) {
        personal = true;
        why.push(`${i === parts.length - 1 ? 'name' : 'folder name'} suggests: ${found.join(', ')}`);
      }
      if (redactKeys(part).found.length) { personal = true; why.push('name contains an API key'); }
    });
    if (inConfidential(rel) && parts.length > 1) { personal = true; why.push('is in the Confidential folder'); }
    if (isDirectory) return { confidential: personal, personal, why };

    const result = { blocked: isSecretFile(name), personal, secrets: [], review: false, why };
    if (result.blocked) {
      why.push('secret file type (.env or .key), never opened');
    } else if (!isTextType(name)) {
      result.review = !personal;
      why.push('not a plain text file (image, scan, PDF or unknown type), never sent');
    } else if ((await lstat(full(rel))).size > MAX_BYTES) {
      result.review = !personal;
      why.push('too large to check');
    } else {
      const text = decodeText(await readFile(full(rel)));
      if (text === null) {
        result.review = !personal;
        why.push('contents are not plain text, never sent');
      } else {
        const found = personalText(text);
        if (found.length) { result.personal = true; why.push(`text contains: ${found.join(', ')}`); }
        const redacted = redactKeys(text);
        result.secrets = redacted.found;
        if (redacted.found.length) why.push(`text contains: ${redacted.found.join(', ')}`);
        result.text = redacted.text; // the only version that can ever leave
      }
    }
    result.confidential = result.personal || result.secrets.length > 0;
    return result;
  }

  // The name the model is allowed to see, plus a note on the page if flagged.
  async function publicEntry(rel, isDirectory) {
    const name = rel.split('/').at(-1);
    const info = rel === CONFIDENTIAL && isDirectory ? { why: [] } : await inspect(rel, isDirectory);
    let shown = aliases.get(rel);
    if (!shown && (info.confidential || ALIAS.test(name))) {
      const ext = extname(name).toLowerCase();
      shown = `confidential-${++count}${/^\.(txt|md|csv|log|pdf|jpe?g|png)$/.test(ext) ? ext : ''}`;
      aliases.set(rel, shown);
      originals.set(shown, name);
    }
    shown ??= name;
    const status = info.blocked ? 'blocked' : info.confidential ? 'confidential' : info.review ? 'needs_review' : undefined;
    if (status) {
      const label = info.blocked ? 'Blocked' : info.review ? 'Needs my review'
        : info.personal ? 'Confidential: personal' : 'Confidential: secret redacted';
      report({ id: rel, file: mask(rel), sentAs: shown === name ? undefined : shown, label, why: [...new Set(info.why)] });
    }
    return { name: shown, directory: isDirectory, ...(status && { status }) };
  }

  async function children(rel) {
    const entries = await readdir(full(rel), { withFileTypes: true });
    if (entries.length > 100) throw new Refused('Demo directory has too many entries');
    return entries.filter(e => !e.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name));
  }

  // Turn a path written by the model into a real one. Each part must exactly match
  // a public name, so Windows spellings such as "ENV~1" or "a.key::$DATA" fail.
  async function resolvePath(value, { missingLeaf = false } = {}) {
    if (typeof value !== 'string' || !value || value.includes('\0') ||
        isAbsolute(value) || value.includes(':') || value.includes('\\') ||
        value.split('/').some(part => part === '..' || part === ''))
      throw new Refused('Use a relative path inside the demo directory');
    const parts = value.split('/').filter(part => part !== '.');
    let rel = '', directory = true, shown = '';
    for (let i = 0; i < parts.length; i++) {
      if (!directory) throw new Refused('Parent is not a directory');
      let match;
      for (const entry of await children(rel)) {
        const publicName = (await publicEntry(child(rel, entry.name), entry.isDirectory())).name;
        if (publicName === parts[i]) { match = entry; break; }
      }
      if (!match) {
        if (missingLeaf && i === parts.length - 1)
          return { rel: child(rel, parts[i]), shown: parts[i], exists: false };
        throw new Refused('Not found. Use names exactly as list_files shows them. Symlinks are not allowed.');
      }
      rel = child(rel, match.name);
      directory = match.isDirectory();
      shown = parts[i];
    }
    return { rel, shown, directory, exists: true };
  }

  function checkNewName(name) {
    if (/[<>:"|?*\x00-\x1f]|[. ]$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) || ALIAS.test(name))
      throw new Refused('That name is not allowed.');
  }

  const schema = properties => ({ type: 'object', properties,
    required: Object.keys(properties), additionalProperties: false });
  const string = { type: 'string' };
  const tool = (name, description, inputSchema, execute) => ({ description, inputSchema,
    async execute(args, context) {
      context.signal.throwIfAborted();
      try {
        if (await realpath(context.workspace) !== root) throw new Refused('Wrong workspace');
        // Upsert activity by these IDs: callback delivery can precede the UI's
        // consumption of the durable tool_started event.
        activity({ phase: 'callback', name: `files.${name}`, args,
          sessionId: context.sessionId, turnId: context.turnId, callId: context.callId });
        await context.progress(`Running files.${name}`);
        return await execute(args);
      } catch (error) {
        // Returned rather than thrown: a thrown error would end the whole run.
        return { error: error instanceof Refused ? error.message : SAFE_ERRORS[error.code] ?? 'The operation failed.' };
      }
    },
  });

  const toolset = { namespace: 'files', tools: {
    list_files: tool('list_files', 'List one directory inside the demo. Use . for its root. Entries may have a status: blocked, confidential or needs_review.',
      schema({ path: string }), async ({ path }) => {
        const target = await resolvePath(path);
        if (target.directory === false) throw new Refused('That is not a folder.');
        const listing = [];
        for (const entry of await children(target.rel))
          listing.push(await publicEntry(child(target.rel, entry.name), entry.isDirectory()));
        return listing;
      }),
    read_file: tool('read_file', 'Read a demo text file, at most 64 KiB. Protected contents are withheld.',
      schema({ path: string }), async ({ path }) => {
        const { rel, directory } = await resolvePath(path);
        if (directory) throw new Refused('Expected a file');
        const info = await inspect(rel, false);
        if (info.blocked) return { blocked: true, message: 'This file type is never opened. Leave it where it is.' };
        if (info.personal) return { confidential: true, message: 'Contents withheld. Propose moving it to Confidential/.' };
        if (info.review) return { needs_review: true, message: 'Needs my review. Contents withheld. Leave it where it is.' };
        // The path (the model's own, public one) keeps many results from being mixed up.
        return info.confidential
          ? { path, confidential: true, text: info.text, message: 'Secrets were redacted. Propose moving it to Confidential/.' }
          : { path, text: info.text };
      }),
    create_directory: tool('create_directory', 'Create one subdirectory. Requires approval.',
      schema({ path: string }), async ({ path }) => {
        const target = await resolvePath(path, { missingLeaf: true });
        if (target.exists) throw new Refused(SAFE_ERRORS.EEXIST);
        checkNewName(target.shown);
        await mkdir(full(target.rel));
        if (target.rel !== CONFIDENTIAL) newFolders.add(target.rel);
        return { created: path };
      }),
    delete_directory: tool('delete_directory', 'Remove an empty subdirectory only. Requires approval.',
      schema({ path: string }), async ({ path }) => {
        const { rel } = await resolvePath(path);
        if (!rel) throw new Refused('Cannot remove the demo root');
        await rmdir(full(rel)); // fails unless the folder is empty
        newFolders.delete(rel);
        return { removed: path };
      }),
    move_file: tool('move_file', 'Move one file without overwriting or renaming protected files. Confidential files may only go into Confidential/. Requires approval.',
      schema({ from: string, to: string }), async ({ from, to }) => {
        const source = await resolvePath(from);
        if (source.directory) throw new Refused('Expected a regular file');
        const info = await inspect(source.rel, false);
        if (info.blocked) throw new Refused('Blocked files stay where they are.');
        if (info.review) throw new Refused('This file needs my review and stays where it is.');
        const destination = await resolvePath(to, { missingLeaf: true });
        const realName = source.rel.split('/').at(-1);
        let targetRel = destination.rel;
        const sameName = destination.shown === source.shown;
        // Writing to the file's own (hidden) name keeps the real name.
        if (sameName) targetRel = child(targetRel.split('/').slice(0, -1).join('/'), realName);
        if (info.confidential) {
          if (inConfidential(source.rel)) throw new Refused('It is already in Confidential/.');
          if (!sameName || to !== `${CONFIDENTIAL}/${source.shown}`)
            throw new Refused(`Confidential files can only move to ${CONFIDENTIAL}/${source.shown}`);
        }
        if (destination.exists) throw new Refused(SAFE_ERRORS.EEXIST);
        if (!sameName) {
          checkNewName(destination.shown);
          if (isSecretFile(destination.shown)) throw new Refused('That name is not allowed.');
        }
        // link is exclusive: an existing destination is never overwritten.
        // Both paths are on the same demo filesystem. No shell or Git access.
        await link(full(source.rel), full(targetRel));
        if (aliases.has(source.rel)) {
          aliases.set(targetRel, aliases.get(source.rel));
          aliases.delete(source.rel);
        }
        try { await unlink(full(source.rel)); }
        catch {
          return { completed: false, destinationCreated: true, sourceRetained: true,
            message: 'Both paths may exist. Inspect them before any retry.' };
        }
        return { moved: { from, to } };
      }),
  } };

  // For the page only (never the model): swap hidden names back, then mask.
  const describe = value => mask(String(value).split('/').map(part => originals.get(part) ?? part).join('/'));

  return { toolset, describe, reset };
}

export async function fileTools(directory, activity) {
  return (await createGuardedFiles(directory, { activity })).toolset;
}
