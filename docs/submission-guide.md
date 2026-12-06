# ParikshaHub — Step-by-Step Guide to Run, Deploy, Record & Submit

> **Deadline:** Sunday, 6 December 2026, 11:59 PM IST  
> **Submission Form:** https://forms.gle/xSqJPfBENxRfm5By7  
> **GitHub Account:** https://github.com/ramlakhan14

---

## Step 1: Run & Verify Locally in Browser (Right Now)
Open PowerShell in `D:\parikshahub`:
```powershell
npm run start:local
```
- Wait until you see `ParikshaHub API Gateway & Read Model: http://127.0.0.1:3000` and Vite opens on **`http://localhost:5173`**.
- Open **`http://localhost:5173`** in Chrome/Edge.
- Click the one-click Demo buttons in the top bar (**Candidate (Aarav)**, **Board Admin**, **Subject Expert**, **Hub Operator**, **Department (REV)**) to walk through every workflow in the browser.

To run the automated tests, seeded scenario runner, and load test:
```powershell
npm test                  # Vitest property-based invariant tests + all 18 scenarios
npm run test:scenarios    # Seeded CLI scenario runner (--seed=42)
npm run loadtest          # Scaled-down result lookup load test
```

*(Note: Reviewers with Docker installed can run `docker compose up --build` for the multi-container Postgres + Redis + RabbitMQ + MinIO stack.)*

---

## Step 2: Push to a Public GitHub Repository (`https://github.com/ramlakhan14/parikshahub`)
1. Go to https://github.com/new while signed in as `ramlakhan14`:
   - Repository name: **`parikshahub`**
   - Visibility: **Public**
   - Do **not** initialize with README/gitignore (we already created them).
2. Commit and push from `D:\parikshahub` (create meaningful commits or push the structured commit history):
   ```powershell
   git branch -M main
   git remote add origin https://github.com/ramlakhan14/parikshahub.git
   git push -u origin main
   ```
3. Verify in a **Private / Incognito browser window** that `https://github.com/ramlakhan14/parikshahub` opens publicly and contains **no `.env` secrets or personal data**.

---

## Step 3: Deploy the Live Demo URL (Fastest Free Option: Render.com)
Because `scripts/local-dev.ts` serves the built React Vite app (`frontend/dist`) directly on `PORT` alongside the API Gateway, services, workers, and simulators, you can deploy the entire live interactive demo as **one Render Web Service** in ~5 minutes:
1. Go to https://dashboard.render.com -> **New +** -> **Web Service** -> Connect **`ramlakhan14/parikshahub`**.
2. Settings:
   - **Runtime**: `Node`
   - **Build Command**: `npm ci --include=dev && npm --prefix frontend ci --include=dev && npm run build`
   - **Start Command**: `NO_VITE=1 RUNTIME_MODE=local node dist/scripts/local-dev.js`
   - **Environment Variables**: `NODE_ENV=production`, `RUNTIME_MODE=local`, `NO_VITE=1`, `JWT_SECRET=<random-long-string>`
   *(Or deploy directly using the included `render.yaml` Blueprint in the repo!)*
3. Copy your live URL (e.g. `https://parikshahub.onrender.com`).
4. Update `README.md` with your live URL and video link, commit, and `git push` **before 11:59 PM IST**.

---

## Step 4: Record Your 3-Minute Walkthrough Video (Loom or Google Drive)
Keep it **≤ 3 minutes** (2:30–2:50 is ideal):
- **0:00 – 0:45 (Architecture & Decisions)**: Show `README.md` / `docs/solution.md` architecture diagram. Explain the 6 isolated services (`exam-identity`, `payment`, `allocation`, `scanning-scoring`, `notification`, `gateway`), Transactional Outbox + RabbitMQ priority queues, and how you resolved key conflicts (e.g., scoring continues while 3k sheets await review, publication waits; SMS 100/s rate limit + silent drop fallback to WhatsApp).
- **0:45 – 2:10 (Live Browser + Failure Demo)**:
  - Open the live UI: sign in as **Board Admin**, run Deterministic Allocation -> Bulk Admit Cards -> Publish Results.
  - Show **Simulators** tab: toggle Payment Timeout / DEPT-02 Down / Cancel Centre -> show QR Verification immediately flagging old card `INVALID`, and show `npm run test:scenarios` passing all 18 scenarios + `fast-check` randomized invariant tests.
- **2:10 – 2:50 (Scale & Trade-offs)**: Show `docs/operations.md` capacity math for 9 lakh admit cards and 20 lakh/hr result lookups (Read Model + Redis surviving scoring service shutdown). State honestly what you prioritized first and what you'd extend next.

Upload to **Loom** or **Google Drive** and set sharing to **"Anyone with the link can view"**.

---

## Step 5: Pre-Submit Incognito Check & Google Form Answers
Open all 3 links in an **Incognito / Private browser window**:
- GitHub Repo: `https://github.com/ramlakhan14/parikshahub`
- Live URL: `https://...`
- Video Link: `https://...`

### Ready-to-Use Short Written Answers for `https://forms.gle/xSqJPfBENxRfm5By7`
*(Adjust wording into your own voice so you can explain every point live!)*

1. **How did you derive requirements and resolve conflicts in the brief?**
   > The brief intentionally had tensions: (a) 3,000 unreadable sheets vs. not delaying scoring vs. never publishing incomplete results — I decoupled ingestion/scoring so 8.97L readable sheets score immediately while `NEEDS_REVIEW` sheets route to a human queue, and enforced an Invariant 6 publication gate (`409 Conflict`) until every non-absent/non-corrupt sheet is scored; (b) Payment gateway callback vs. status query disagreements — I used an idempotent ledger with `UNIQUE(applicant_id, purpose, reference_id)` that settles `PAID` conservatively if either confirms success and never downgrades `PAID`; (c) 3-day-prior centre cancellation — I moved only the affected centre's candidates so unaffected candidates' seats and admit cards stay untouched, reissued cards at priority `10`, and invalidated old QR tokens; (d) 100/s SMS limit + 2% silent drops — I added a Redis token bucket plus a delivery-receipt SLA sweeper that falls back once to WhatsApp per `(candidate, event, revision)`.

2. **Explain your service boundaries, broker/queue choice, and failure isolation.**
   > I split the platform into 6 services with separate PostgreSQL databases (`exam-identity`, `payment`, `allocation`, `scanning-scoring`, `notification`, `gateway`/read-model) plus 4 independent worker types and 5 fault-injectable simulators. Services never read each other's databases; state changes and `outbox_events` commit in the same ACID transaction and publish via an Outbox Relay. I chose RabbitMQ because one broker handles both topic-routed versioned domain events (`result.*.v1` and `.v2` coexisting) and `x-max-priority` work queues (so urgent photo updates/centre cancellations jump ahead of bulk runs) with `prefetch` back-pressure and dead-letter exchanges. On result day, `gateway` serves lookups from its own read model + Redis cache so peak traffic survives even if `scanning-scoring` is stopped.

3. **What did you prioritize first, what did you leave out, and how did you verify invariants?**
   > I prioritized correctness invariants over UI polish: transactional outbox + idempotent consumers, deterministic allocation (`applied_at, applicant_id`) with Postgres `CHECK` capacity constraints, crash-resumable scoring/card workers, versioned keys/normalisation, and bit-for-bit merit list rebuild from history. I kept the React UI functional and focused on role workflows and fault switches, and used synthetic OMR PNGs (`pngjs`) instead of computer-vision bubble detection. I verified invariants with `fast-check` property-based randomized action sequences, a seeded 18-scenario end-to-end runner (`npm run test:scenarios`), and a scaled load test (`npm run loadtest`).
