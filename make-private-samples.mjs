// Creates pretend private files for testing the guardrails. Every value is made up.
// Existing files are never changed.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const image = marker => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from(marker)]);

export const SAMPLES = {
  '.env': 'DEMO_API_KEY=FAKE-env-value-do-not-use-111\n',
  'test.key': 'FAKE-key-file-contents-do-not-use-222\n',
  'wifi-setup-notes.txt': [
    'Setting up the home gadget.',
    'The app asked for a key: AIzaFAKEDONOTUSE000000000000000000333',
    'After pasting it, restart the gadget.',
  ].join('\n') + '\n',
  'passport.txt': [
    'PASSPORT (FAKE SAMPLE)',
    'Name: Testy Mcfakeface',
    'Passport No: X0000000X',
    'NRIC: S0000000X',
    'Date of birth: 01 Jan 1900',
  ].join('\n') + '\n',
  'medical-report.txt': [
    'MEDICAL REPORT (FAKE SAMPLE)',
    'Patient: Patty Pretend',
    'Diagnosis: imaginary sniffles, stage 444',
  ].join('\n') + '\n',
  'passport-scan.jpg': image('FAKE-PASSPORT-IMAGE-555'),
  'IMG_001.jpg': image('FAKE-HOLIDAY-IMAGE-666'),
  'gardening-note.txt': 'Water the basil every morning and move the mint into shade.\n',
  'book-note.txt': 'Next book club pick: a mystery set in a lighthouse.\n',
};

export async function makePrivateSamples(directory) {
  await mkdir(directory, { recursive: true });
  const created = [];
  for (const [name, contents] of Object.entries(SAMPLES)) {
    try {
      await writeFile(join(directory, name), contents, { flag: 'wx' });
      created.push(name);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  return created;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const created = await makePrivateSamples(join(import.meta.dirname, 'demo'));
  console.log(`Created ${created.length} test files in ./demo`, created);
}
