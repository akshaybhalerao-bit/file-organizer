// Puts ./demo back to unsorted. It moves files to the top of the folder, removes
// folders that are then empty, and re-creates any missing trip files. It never
// deletes or overwrites a file, never follows links, and never touches memory.
import { link, lstat, mkdir, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TRIP_SAMPLES = {
  'trip-seaside.txt': 'Family trip to the seaside with the kids in August. Pack buckets, spades and sunscreen.\n',
  'trip-theme-park.txt': 'Family trip: theme park weekend with the children. Book the early tickets.\n',
  'trip-client-berlin.txt': 'Work trip to Berlin to meet a client. Flight on Tuesday, back Thursday.\n',
  'trip-conference.txt': 'Work trip: conference in Porto. Hotel is near the venue.\n',
  'receipt-conference-hotel.txt': 'Receipt: hotel for the Porto conference work trip. Total 240.00.\n',
  'receipt-theme-park.txt': 'Receipt: theme park tickets for the family trip with the kids. Total 96.00.\n',
};

export async function resetDemo(demo) {
  await mkdir(demo, { recursive: true });
  if (!(await lstat(demo)).isDirectory()) throw Error('demo must be a real folder, not a link');
  let moved = 0, kept = 0;

  async function flatten(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) continue; // could point outside demo
      if (stat.isDirectory()) {
        await flatten(path);
        await rmdir(path).catch(error => { if (error.code !== 'ENOTEMPTY') throw error; });
      } else if (folder !== demo) {
        try {
          await link(path, join(demo, entry.name)); // fails rather than overwrites
          await unlink(path);
          moved++;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          kept++; // same name already at the top: leave this one where it is
        }
      }
    }
  }
  await flatten(demo);

  const created = await addTripSamples(demo);
  return { moved, kept, created };
}

export async function addTripSamples(demo) {
  let created = 0;
  for (const [name, text] of Object.entries(TRIP_SAMPLES)) {
    try { await writeFile(join(demo, name), text, { flag: 'wx' }); created++; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  return created;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { moved, kept, created } = await resetDemo(join(import.meta.dirname, 'demo'));
  console.log(`Demo reset: ${moved} files moved back, ${created} trip files added, ${kept} left in place (same name).`);
}
