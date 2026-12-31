// Creates 10 practice text files in ./demo.
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const demo = join(import.meta.dirname, 'demo');

const samples = {
  'note-01.txt': 'Team meeting, Monday. Agenda: release date, open bugs. Action: Sam to send the notes.',
  'note-02.txt': 'Tomato soup recipe: 6 tomatoes, 1 onion, 2 cloves garlic. Simmer 30 minutes, then blend.',
  'note-03.txt': 'Travel plan: train to Lisbon on 4 May, two nights at a guesthouse, return 6 May.',
  'note-04.txt': 'Receipt: Corner Hardware. Light bulbs 8.50, tape 3.20. Total 11.70. Paid by card.',
  'note-05.txt': 'Project idea: a small app that reminds me to water the plants. Next step: sketch the screen.',
  'note-06.txt': 'Pancake recipe: 1 cup flour, 1 egg, 1 cup milk, pinch of salt. Fry in butter.',
  'note-07.txt': 'Budget review meeting. Decided to delay the new laptops until spring.',
  'note-08.txt': 'Receipt: City Books. Two paperbacks. Total 24.98. Keep for expenses.',
  'note-09.txt': 'Packing list for the mountain trip: boots, rain jacket, water bottle, map.',
  'note-10.txt': 'Project status: website redesign is half done. Blocked on the new logo.',
};

await mkdir(demo, { recursive: true });
if ((await readdir(demo)).length) {
  console.log('./demo is not empty, so nothing was changed. To start over, delete the demo folder and run this again.');
} else {
  for (const [name, text] of Object.entries(samples)) {
    await writeFile(join(demo, name), text + '\n', { flag: 'wx' });
  }
  console.log('Created 10 sample files in ./demo');
}
