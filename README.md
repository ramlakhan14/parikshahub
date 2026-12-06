# ParikshaHub

**ParikshaHub** is a fault-tolerant, event-driven public examination platform built for the Saptagiri State Recruitment Board (taking an exam from registration and fee payment through seat allocation, admit cards, OMR scan ingestion, versioned scoring/normalisation, result publication, and multi-channel/department notifications).

---

## Quick Start (One Command)

### Option A: Docker Compose (Reviewer One-Command Full Stack)
Requires only Docker (`docker compose`):
```bash
git clone https://github.com/ramlakhan14/parikshahub.git
cd parikshahub
docker compose up --build
```
This boots **PostgreSQL 16** (6 isolated databases), **Redis 7**, **RabbitMQ**, **MinIO (S3)**, all **6 backend services**, **4 independent workers**, the **5 fault-injectable simulators**, the **React Vite UI** (`http://localhost:5173`), API Gateway (`http://localhost:3000`), and seeds demo data automatically.

### Option B: Zero-Docker Local Mode (Node.js 22+)
Runs the full platform (using PostgreSQL via `@electric-sql/pglite`, in-process RabbitMQ-compatible broker, cache, local S3 store, all workers, simulators, and React Vite dev server):
```bash
npm install
npm --prefix frontend install
npm run start:local
```
Open **`http://localhost:5173`** in your browser.

---

## Scaling, Stopping, and Killing Workers (Docker)
Run multiple copies of any worker:
```bash
docker compose up -d --scale scoring-worker=3 --scale admit-card-worker=3
```
Stop, kill, or restart any single component independently while the rest of the platform copes:
```bash
docker compose kill scoring-worker
docker compose start scoring-worker
docker compose stop scanning-scoring   # Result lookups on gateway still serve 200 OK
```

---

## Tests, Scenario Runner, and Load Test
```bash
# 1. Run full Vitest suite (property-based invariant tests + all 18 scenarios)
npm test

# 2. Run the seeded CLI scenario runner directly (repeatable from seed)
npm run test:scenarios
npx tsx tests/scenario-runner.ts --scenario=3 --seed=42

# 3. Run the scaled-down result lookup load test (or point at live Docker stack)
npm run loadtest
npx tsx tests/load-test.ts --base-url=http://localhost:3000
```

---

## Demo Logins
All demo accounts use password **`password123`** (also available as one-click login buttons in the UI top bar):

| Role | Email | Password |
|---|---|---|
| **Board Admin** | `admin@parikshahub.gov.in` | `password123` |
| **Subject Expert** | `expert@parikshahub.gov.in` | `password123` |
| **Hub Operator** | `hub@parikshahub.gov.in` | `password123` |
| **Department (Revenue)** | `dept@parikshahub.gov.in` | `password123` |
| **Applicant (Standard)** | `aarav@example.com` | `password123` |
| **Applicant (PwD + Scribe + Waiver)** | `diya@example.com` | `password123` |

---

## Links
- **GitHub Repository**: `https://github.com/ramlakhan14/parikshahub`
- **Live Deployment URL**: `<ADD_YOUR_DEPLOYED_URL_BEFORE_FINAL_PUSH>`
- **Walkthrough Video (≤ 3 min)**: `<ADD_YOUR_LOOM_OR_DRIVE_LINK_BEFORE_FINAL_PUSH>`

---

## Documentation Index
- [docs/solution.md](docs/solution.md) — Derived requirements, resolved conflicts, architecture diagram, service/worker boundaries, ADRs, scenario table, limitations, and AI verification notes.
- [docs/openapi.yaml](docs/openapi.yaml) — OpenAPI 3.0 specification for public, candidate, admin, hub, simulator, and department endpoints.
- [docs/events.md](docs/events.md) — Event & queue catalogue (v1/v2 shapes, transactional outbox, retry/DLQ rules, department HMAC signature verification).
- [docs/operations.md](docs/operations.md) — Deployment topology, capacity math for admit card & result day, measured load test benchmarks, monitoring, and cost estimates.
- [docs/submission-guide.md](docs/submission-guide.md) — Step-by-step instructions to push to GitHub, deploy live, record the 3-min video, and fill out the submission form.
