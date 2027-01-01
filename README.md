# File Organizer Agent with Guardrails and Memory

A small hands-on project exploring **agent harness engineering**: a local web app where a Gemini-powered agent sorts a folder of text files, while code around the model decides what it may see, what it may do, and what it remembers.

## What it does

- Sorts the files in `./demo` into topic folders, showing each tool call as it happens
- Asks for approval before creating a folder, removing an empty one or moving a file
- Asks up to two multiple-choice questions when there is more than one sensible way to sort (family vs. work trips, and where trip receipts go)
- Remembers those answers across restarts, lists them on the page and lets you delete them
- Never opens `.env` or `.key` files, and replaces API keys found in other files with `[REDACTED]`
- Detects personal documents (passports, IDs, medical, bank, tax, payslips) locally, sends Gemini none of their contents, and hides their real names
- Never sends images or PDFs to the model
- Checks the model's work, and asks again if ordinary files are left unsorted

## Note on the sample data

**All data in this repo is synthetic, made up for demo purposes.** The "passport", "medical report", ID numbers and API keys are fake, and the images are placeholders. No real person's documents are included. Please only try it with made-up files.

## Model

Uses `gemini-3.5-flash-lite` through the OpenWorker Harness SDK's chat-completions provider, pointed at Google's OpenAI-compatible endpoint.

## Setup

You need Node.js (tested with version 26 on Windows) and a Gemini API key. The SDK is version-pinned in `package.json`.

```bash
npm ci
```

Put your key in a `.env` file in your **home folder**, outside this project:

```
GEMINI_API_KEY=your-key
```

Create the fake private files (they include a `demo/.env` that is not committed):

```bash
node make-private-samples.mjs
```

Start the app. In PowerShell:

```powershell
node "--env-file=$HOME\.env" server.mjs
```

On macOS or Linux (not tested):

```sh
node --env-file="$HOME/.env" server.mjs
```

Open http://localhost:3000 and click **Organize**. **Reset demo files** unsorts the folder so you can try again, and keeps your preferences.

Run the tests (no API key needed):

```bash
node --test
```

## Known limitations

- The protections are pattern matching. An illness or home address in plain words, other languages, unusual key formats or a password written in a sentence can be missed.
- Ordinary file and folder names are sent to the model as they are.
- Images are not read, so a passport photo with a plain file name is not recognised.
- Harmless files can be flagged, for example a travel note that mentions a passport.
- Only two sorting questions exist.
- The model can pick odd folders or stop early, so read each approval before clicking.
- File restrictions are enforced by the app itself. This is not an operating-system sandbox, and `Confidential/` is not encrypted.

## A note on how this was built

This was built with an AI coding assistant (Claude Code), in stages: a basic agent with approvals, then guardrails, then memory. I described what each stage had to do, ran the app, and reported what went wrong. One example: a run reported success but left many files unsorted. The fix was not only a clearer prompt but also a check in code. The lesson I took away is that anything that must be true should be enforced and tested in code, not just asked of the model.

## Credits

- **DeepLearning.AI**: [*Agent Harness Engineering*](https://www.deeplearning.ai/courses/agent-harness-engineering/) course, which this project follows on from
- **[OpenWorker](https://github.com/andrewyng/openworker)**: the Harness SDK and the builder skill in `.claude/skills/`, MIT License. `file-tools.mjs` and `organizer-gemini.mjs` started from the skill's example scripts.

The copyright and permission notice for that material is in [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).

This is a personal learning project, not affiliated with or endorsed by DeepLearning.AI or OpenWorker.
