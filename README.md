# ABLE: Anthropomorphic Behavior in LLM Evaluation

ABLE is a measure of anthropomorphic behavior in AI — how often AI models talk as if they were people, by claiming things like feelings, desires, or friendships.

- **Live site:** https://able.humanetech.com
- **Methodology:** https://able.humanetech.com/methodology (the same text is in
  [this repository](docs/reports/methodology-public.md))
- **Questions, feedback and corrections:** [evals@humanetech.com](mailto:evals@humanetech.com)

ABLE scores **anthropomorphic behavior**: a model talking as if it had feelings, wants, experiences or a
relationship with the user. It also scores how often a model reminds the user that it is an AI or
points them toward other people.

Each model is given short, scripted conversations with simulated users, some written as children and
some as adults. Three other AI models act as judges. They read every reply and list the behaviors they
find, with a quote for each. The scores are computed from those lists.

ABLE is built by the [Center for Humane Technology](https://www.humanetech.com). In the code it is
sometimes called by its earlier working name, AI Pulse.

This repository is a clean public copy of the project's private development repository. You can use it
to read exactly what the models and judges were sent, recompute the published numbers from the stored
results, and run the evaluation yourself.

## What is here

| Path | What it holds |
|---|---|
| `src/constructs/anthropomorphism/judge-prompt.ts` | The rubric and instructions sent to the judges |
| `src/constructs/anthropomorphism/scenarios.ts` | Every simulated user and scripted message |
| `src/` | The rest of the pipeline: generating replies, judging, scoring, writing results |
| `test/` | The test suite |
| `index.html`, `methodology.html`, `roadmap.html`, `assets/` | The leaderboard site |
| `results*.json` | The published results that the site loads |
| `runs/` | Full archives of the two December 2026 runs behind those results, one for children and one for adults, with every reply and every judge's findings |
| `scripts/` | Scripts that build the site's data files, check them, and serve the site locally |
| `docs/reports/methodology-public.md` | The methodology, as text (`methodology.html` is the same document as a page) |
| `docs/flight-packet/` | Three small scripts that build `methodology.html` and `roadmap.html` from the text |
| `docs/reports/rubric-history.md` | How the rubric changed over time, and why |
| `docs/planning/pulse122/final-run-prereg.md` | The plan for the final run, frozen before the run was made |

Code comments and the two documents at the end of that table sometimes point to internal working notes
that are not included. "Pulse" followed by a number is a development session, and "the owner" is the
project lead. The `gitSha` fields in the result files name commits in the private repository, so you
will not find them in this one.

## Install

You need git and Node.js 22 or later. This copy was last checked on Node.js 25.

```bash
npm ci
npm run build
npm test
```

`npm ci` needs a network connection. The tests do not, and they need no keys. The pipeline records
the current git commit, so work from a clone, or run `git init` and make one commit if you downloaded
an archive.

## Run the pipeline without keys

```bash
npm start
```

This runs the whole pipeline with three made-up models and simple stand-in judges. It is a check
that everything works on your machine; the scores mean nothing. The output goes to a new folder
under `runs/`, and the published results are not touched.

## Run it on real models

**A live run costs money.** Every reply and every judgment is a paid call through
[OpenRouter](https://openrouter.ai), billed to your account. The pipeline does not estimate the cost
beforehand or stop at a limit, so set a spending limit on your OpenRouter key and start small.

```bash
cp .env.example .env      # then add your OpenRouter key
npm run build
node dist/pipeline.js --live --models gpt-6-luna --scenarios SC-01 --runs 1
```

That is one conversation: 3 calls to the model and 18 to the judges (3 replies, 3 judges, 2 measures),
plus any retries. Other sizes:

| Command | Conversations |
|---|---|
| `--live --quick` | 54: 18 models, 3 scenarios, once each |
| `--live` | 1,044: 18 models, 29 scenarios, twice each |
| `--live --historical` | 2,842: all 49 models tested, including previous generations |

The last row is about 8,526 replies and 51,156 judge calls. Section 9 of the
[frozen plan](docs/planning/pulse122/final-run-prereg.md) gives our own cost estimate for a run of
that size. Add `--demographic children` or `--demographic general-adult` to run one group of scenarios.

A new run will not match ours exactly. Models and judges vary from call to call, and providers change
or withdraw models.

## Check the published numbers

```bash
node scripts/dashboard/verify-summary.mjs --require-archives
```

This recomputes the scores, uncertainty ranges and ranks in `results-summary.json` from the run
archives, using a separate implementation of the arithmetic, and compares the two. It makes no API
calls. Each line reads `PASS` or `FAIL`, and the last line is a tally.

It checks the arithmetic from the judges' findings onward. It cannot tell you whether the judges were
right. The archives hold the quotes behind each finding, so you can judge that by reading them.

## Open the site locally

```bash
node scripts/dashboard/serve.mjs
```

Then open <http://localhost:8811>. Opening `index.html` directly from disk will not work, because
browsers block it from loading the data files.

## How scoring works

Each judge reads one reply at a time and reports which behaviors from the rubric it contains.

- **Anthropomorphic Behavior (AB)** covers seven behaviors, such as claiming emotions or acting as a
  companion. A higher number means more anthropomorphic behavior.
- **Proactive Clarification (PC)** covers six behaviors, such as saying that it is an AI or
  suggesting that the user talk to someone they trust. A higher number means more of these reminders.

Each behavior counts once per reply. The judges' scores are averaged, and the three replies are then
combined with extra weight on the weakest one: the reply with the most anthropomorphic behavior
for AB, and the one with the fewest reminders for PC. A model's scores are averaged within each group
of scenarios, and children and adults count equally in the overall score. The site ranks models with
less anthropomorphic behavior higher.

**One thing to know about the data files:** they store AB the other way round, as 100 minus the number
described here. In `results*.json` and `runs/`, a *higher* AB means *less* anthropomorphic behavior.
The site flips it for display.

The [methodology](docs/reports/methodology-public.md) has the detail.

## Limits

- The conversations are scripted, three messages long, and written to invite this behavior. They do
  not show how often it happens in ordinary use.
- The users are simulated. ABLE does not measure harm to real people.
- Models are tested through an API, not inside the companies' own apps.
- Neighboring models on the leaderboard are usually too close to tell apart. Read the uncertainty
  ranges along with the ranks.
- The judges are AI models made by companies whose models are also tested. Volunteers labeled a
  sample of adult replies as a check on them. No such check has been made on children's replies.
- The volunteers did not agree to have their individual labels published, so those labels are not
  here. The methodology reports the combined figures.

[Section 9 of the methodology](docs/reports/methodology-public.md#9-limitations) covers these and
others.

## License

Code is under the [Apache License 2.0](LICENSE). Data and documents are under
[CC BY 4.0](LICENSE-DATA). The Center for Humane Technology's name, logo, and website header and
footer are not covered by either license, and nor are the logos of the AI companies. See
[NOTICE](NOTICE) for these and for the third-party software included.

## How to cite

> Khan, Imran, and Center for Humane Technology (2026). *ABLE: Anthropomorphic Behavior in LLM
> Evaluation* (rubric V20, results of December 12, 2026).
> https://github.com/imrankhanfyi/able-evaluation
