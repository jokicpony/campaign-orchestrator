# Campaign Orchestrator (v2)

**Publish Meta ads at scale without losing human craft.**

Campaign Orchestrator is a shared, self-hosted workspace for performance
marketing teams that ship a lot of Meta creative. It connects Google Drive,
your Meta ad account's top-performing copy, a Gemini-powered Copy Workbench,
and the Meta Marketing API — always publishing **PAUSED**, so nothing spends
until a human turns it on.

![Build Mode Focus view paired with the Copy Workbench](docs/images/build-focus-workbench.png)

---

## Why this exists

Scaling Meta ads shouldn't mean choosing between two bad extremes:

1. **Spreadsheet + Ads Manager drudgery** — downloading files from Drive,
   copy-pasting headlines and primary texts one by one, fixing naming
   conventions by hand, and losing track of what was actually QA'd.
2. **Fully automated "slop" pipelines** — handing creative pairing, copywriting,
   and campaign structure over to a black box that strips out brand voice and
   strategic judgment.

We believe great paid social still depends on **human touch and taste** —
thoughtful copywriting, intentional pairing of creative and hooks, clean
campaign structure, and real QA before launch. Campaign Orchestrator removes
the repetitive upload and assembly overhead while keeping strategists and media
buyers firmly in control of every creative decision.

### Two modes, two workflows

- **Build Mode — designed for the creative strategist & copywriter.**
  Pull assets straight from Google Drive, pair visuals with hooks, blend proven
  top performers with AI-assisted copy and your own writing, and assemble clean,
  properly named ads without touching Ads Manager.
- **Review Mode — designed for the media buyer.**
  Inspect every ad in a feed-style preview with an always-visible Destination
  URL + CTA QC strip, cycle through copy combinations, trade comments with the
  builder, approve what's ready, and batch-publish (or republish) straight to
  Meta — always **PAUSED**.

---

## What's inside (v2)

### Build Mode (Creative Strategist / Copywriter)
- **Focus & All Ads views** — work one ad at a time in **Focus** (creative stack
  + 1-line creative note on the left, Copy Workbench docked on the right) or
  scan the whole launch in **All ads**.
- **Modern Meta ad formats** — **Multi-Media** (up to 10 images and videos;
  same-name aspect ratios like `Hero_1x1` and `Hero_9x16` stack automatically
  per placement), **Carousel** (2–10 cards with per-card headlines), and
  **Single Image / Single Video** (up to 3 sizes published with placement asset
  customization).
- **Copy Workbench** — three flat tabs built around the selected ad:
  - **Copywriter (Gemini)** — live **Context Ribbon** showing active Settings
    (`Voice`, `Personas`, `Kill list`) and an inline **Campaign Context** drawer
    (up to 5 public URLs, Google Docs/Sheets/Slides, or PDFs condensed once into
    fact sheets, plus campaign notes). Pairs output mode pills (**Fill empty**,
    **Primary text**, **Headlines**, **Story**), combinable built-in & custom
    team **Angle Presets**, a single tweak box, per-ad **Creative notes** so
    hooks match what happens visually, silent em-dash/en-dash removal, and
    one-click **Fill** or **Fill all empty** across the whole campaign.
  - **Top performers** — imports the highest-spending headlines and primary
    texts from the last 90 days of your Meta ad account (filterable by product
    name), with one-click **Use**, **All ads**, and **Riff**.
  - **Library** — inline **Write your own** composer (add to this ad or all ads)
    paired with every piece of Active copy in the campaign, usage counts,
    filters, and search.
- **Auto-naming & readiness** — ad and campaign names build themselves from your
  team's templates (plus a standalone **Offline Ad Namer** tab), and a live
  **Ready / N to fix** badge catches missing assets, URLs, or character-limit
  issues before Review.

<details>
<summary>More Build Mode views — Campaign Context &amp; Batch Fill, Top Performers</summary>

#### Campaign Context drawer &amp; Fill All Empty Ads
![Campaign Context drawer and Fill All Empty batch progress inside the Copywriter](docs/images/copywriter-context-drawer.png)

#### Meta Top Performers (90d spend, CTR, ROAS with Use, All ads &amp; Riff)
![Top Performers tab showing 90-day winning copy with Riff, All ads, and Use actions](docs/images/top-performers-library.png)

</details>

### Review Mode & Publish Wizard (Media Buyer)
- **Feed-style QC** — previews primary text, media, domain, headline, and CTA
  with **Next mix** to step through copy rotations, a top-of-card **Destination
  URL + CTA** strip, builder/reviewer comment threads, and keyboard shortcuts
  (`A` approve, `C` request changes, `←` / `→` navigate).

![Review Mode feed preview, Destination URL and CTA QC strip, and Publish controls](docs/images/review-mode-qc.png)
- **Batch Publish & Republish** — 4-step wizard for new or existing campaigns
  and ad sets (objective, budget, pixel, Advantage+ enhancements). Transfers
  files Drive → Meta server-to-server once per batch, polls video processing
  once per batch, halts cleanly on rate limits, renames Drive files after Meta
  confirms each ad, and links straight into Ads Manager. Everything publishes
  **PAUSED**.
- **Shared team workspace** — real-time campaign tabs with soft edit locks,
  team-wide AI token/cost tracking (**Settings → Usage**), and optional 6-month
  idle-campaign cleanup.

---

## Deploy with an AI coding agent

Campaign Orchestrator is designed to be self-hosted as a **private instance for
your own team**. The fastest way to stand it up is to clone this repo and let
your AI coding agent (Claude Code, Cursor, Codex, Antigravity, etc.) drive the
CLI steps with you.

Paste this prompt into your agent inside the cloned repo:

```text
Read README.md, docs/SETUP.md, and CLAUDE.md. Walk me step by step through
setting up and deploying my own private instance of Campaign Orchestrator on
Firebase, Google Cloud (Workload Identity), Meta, and Vercel. Run the CLI
commands you can after confirming my project IDs and slugs, tell me clearly
what I need to click in browser consoles, verify all env vars and rules, and
help me run a paused test publish at the end.
```

### What you'll need before starting

- A **GitHub** account (for your own **private** copy of this repo — your team
  allowlist lives in `firestore.rules` and `storage.rules`).
- A **Google Cloud / Firebase** project on the **Blaze** plan (Google Workspace
  makes Drive sign-in simplest).
- A **Meta business portfolio** (with your ad account and Page) + a **Meta
  developer app**.
- A **Vercel** account (**Pro** for commercial use; publish routes run up to
  300 s).
- A **[Gemini API key](https://aistudio.google.com/apikey)** from Google AI
  Studio for the Copy Workbench.

**[docs/SETUP.md](docs/SETUP.md)** has the complete step-by-step guide (including
an agent vs. human checklist).

---

## Architecture at a glance

```
Google Drive (creative) ──┐
                          ▼
Browser ── Firebase Auth ──▶ Next.js on Vercel ──▶ Meta Marketing API (v25)
   │                         │   API routes        campaigns, ad sets, ads — PAUSED
   └── Firestore ◀───────────┘   (Meta tokens read via Workload Identity, never in browser)
       campaigns, settings,      ──▶ Gemini API (Copy Workbench + page fact sheets)
       server-only secrets       ──▶ optional Cloud Function (ffmpeg, videos > 50 MB)
```

Next.js 16 · React 19 · TypeScript strict · Tailwind CSS 4 · Firebase (Auth,
Firestore, Storage) · Google Drive API v3 · Meta Graph API v25 · Vercel AI SDK
(Gemini) · Vercel · GCP Cloud Functions gen2.

Each team member connects their own Meta account; tokens are stored server-side
in `serverSecrets` and accessed via Vercel OIDC → Google Cloud Workload Identity
Federation, with zero service-account key files anywhere.

---

## Documentation

| Doc | Read it when |
|---|---|
| [docs/SETUP.md](docs/SETUP.md) | Standing up your own instance (human + AI agent walkthrough) |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Managing users, rotating credentials, upgrading, troubleshooting |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Understanding or extending how the app and data model work |
| [docs/META_API.md](docs/META_API.md) | Debugging or updating Meta Marketing API payloads |
| [CLAUDE.md](CLAUDE.md) | Conventions, file map, and hard-won gotchas for coding agents |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Submitting fixes or improvements |
| [SECURITY.md](SECURITY.md) | Security model overview and vulnerability reporting |

---

## Local development

Requires Node.js 22.6 or later.

```bash
git clone https://github.com/jokicpony/campaign-orchestrator.git
cd campaign-orchestrator
npm install
cp .env.example .env.local   # fill in values from your instance (docs/SETUP.md)
npm run dev                  # http://localhost:3000
```

- In `.env.local`, **leave the Workload Identity `GCP_*` variables unset**
  except `GCP_PROJECT_ID` (so local API routes use your
  `gcloud auth application-default login` credentials), and keep
  `META_REDIRECT_URI=http://localhost:3000/api/auth/meta/callback`.
- The Copy Workbench works locally with only `GEMINI_API_KEY`. Meta routes need
  ADC with Firestore access (or test directly on your production Vercel
  deployment, where everything publishes **paused**).

```bash
npm run lint && npx tsc --noEmit && npm test && npm run build
```

## Support

Provided **as-is**, with no guaranteed support. Issues and pull requests are
welcome — it's shared in the spirit of "this was useful to us, maybe it's
useful to you."

## License

[MIT](LICENSE)
