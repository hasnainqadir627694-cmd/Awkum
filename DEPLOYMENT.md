# AWKUM ClassHub — Production Packaging & Free External Scheduler (`cron-job.org`) Deployment Guide

**Abdul Wali Khan University Mardan · Garden Campus**  
*Document Version: 4.0 (Phase 4 — Free `cron-job.org` Automated Scheduler) · Status: Prepared — Manual Hosting & `cron-job.org` Setup Required*

> **Deployment & Billing Notice:** This production architecture requires **NO Google Cloud Billing**, **NO Google Cloud Scheduler**, **NO Google OIDC scheduler service accounts**, and **NO paid subscription services**. Automated Asia/Karachi (PKT) notifications are triggered by the free **`https://cron-job.org/`** external HTTP cron service calling the Express-protected endpoint `POST /api/notifications/scheduler/tick`.  
> **Important:** The repository is prepared and verified by automated tests, **but live hosting deployment, Firestore rules deployment, and manual `cron-job.org` job creation have NOT been executed automatically.** Live Android Web Push delivery is not verified until deployed and tested on a real device.

---

## 1. Full-Stack Production Architecture

AWKUM ClassHub runs as a **single-origin full-stack Node.js + Express service (`server.ts`)**:

1. **Frontend Static & PWA Bundle (`dist/`)**:
   - Built with Vite (`npm run build` → `vite build`) from `index.html`, `src/`, and `public/` (including the single `public/sw.js`, `public/manifest.json`, and PWA icons).
   - When `NODE_ENV=production`, `server.ts` serves `dist/` via `express.static(...)` and routes non-API paths to `dist/index.html`.
2. **Express Backend API (`/api/*`)**:
   - Served from the **exact same origin** as the frontend (`server.ts`), keeping Service Worker registration and Web Push subscriptions bound cleanly to one HTTPS origin.
   - **Public Website Access Preserved:** The hosted Cloud Run / AI Studio web service remains publicly accessible for normal website visitors and PWA clients. Only `POST /api/notifications/scheduler/tick` is protected inside Express via `X-Cron-Secret`.
3. **Firebase Services (`awku-mardan`)**:
   - Cloud Firestore (authoritative business database) + Firebase Authentication.
   - `firestore.rules` and `firestore.indexes.json` are deployed independently via the Firebase CLI.
4. **Free External Scheduler (`cron-job.org` — No In-Process Production Ticker, No Browser Polling)**:
   - `shouldStartLocalBackgroundTicker()` in `server.ts` **intentionally disables** any in-memory Node.js `setInterval` ticker in production and Cloud Run (`backgroundTickerEnabled: false`).
   - Browser-side periodic polling (`setInterval` calling `/student-sync` or `/teacher-sync`) has been removed; `/student-sync` and `/teacher-sync` are strictly read-only status evaluators (`clientPollingAuthoritative: false`).
   - `cron-job.org` acts **only as an external HTTP trigger** sending `POST /api/notifications/scheduler/tick` every minute with `X-Cron-Secret`. It does not host the application or execute business logic.
   - Each tick runs inside a **20-second processing budget** (safely within `cron-job.org`'s 30-second hard timeout), uses **bounded batches** and **atomic Firestore expiring leases**, and persists any remaining work in `notificationSchedulerLog` for seamless continuation on the next minute's tick.

---

## 2. Production Runtime Dependencies & Container Architecture

- **Node.js Version:** **Node.js 24 LTS** (`node:24-slim`).
- **Start Command:** `npm start` → `tsx -- server.ts`.
- **Multi-Stage `Dockerfile`:**
  1. **`builder` (`node:24-slim`)**: Runs `npm ci` + `npm run build` to compile `dist/`.
  2. **`prod-deps` (`node:24-slim`)**: Runs `npm ci --omit=dev` for production `node_modules`.
  3. **`runtime` (`node:24-slim`)**: Copies production `node_modules`, `package.json`, `tsconfig.json`, `server.ts`, `src/server`, `src/lib` (excluding `__tests__`), `src/data`, and `dist/`; sets `NODE_ENV=production`, `PORT=8080`, `NPM_CONFIG_CACHE=/tmp/.npm`; runs as non-root `USER node`; executes `CMD ["npm", "start"]`.

---

## 3. Production Environment Variables (Server-Side Only — Never `VITE_` Prefix for Secrets)

Configure these environment variables in your production hosting environment (AI Studio Build / Cloud Run environment settings):

### 3.1 Secret Server-Side Environment Variables (Keep Confidential — Never Expose in Frontend or Git)

| Variable Name | Purpose | Notes |
| :--- | :--- | :--- |
| **`NOTIFICATION_CRON_SECRET`** | Authenticates `POST /api/notifications/scheduler/tick` via the `X-Cron-Secret` HTTP header | Generate a random >= 32-byte secret (e.g., `openssl rand -hex 32` or `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`). **Fail-closed:** if missing, empty, or placeholder, the scheduler returns HTTP `503`. Never put in URLs or `VITE_*`. |
| **`VAPID_PRIVATE_KEY`** | Signs outgoing Web Push payloads (`web-push`) | Must match `VAPID_PUBLIC_KEY`. Ephemeral key generation is disabled in production. |
| **`CLOUDINARY_API_SECRET`** | Signs Cloudinary uploads & protected avatar URLs | Server-side only; never prefix with `VITE_`. |

### 3.2 Non-Secret Runtime Environment Variables

| Variable Name | Required Production Value / Format | Notes |
| :--- | :--- | :--- |
| **`SCHEDULER_AUTH_MODE`** | `secret` | Explicitly selects `X-Cron-Secret` header authentication for `cron-job.org`. Any unsupported value fails closed (`503`). |
| **`NODE_ENV`** | `production` | Enables static `dist/` serving, Cloud Run ADC, HTTPS enforcement on `/api/notifications/scheduler/tick`, strict VAPID validation, and disables any local background ticker. |
| **`FIREBASE_PROJECT_ID`** | `awku-mardan` | Explicit target Firebase/Firestore project ID. |
| **`VAPID_PUBLIC_KEY`** | Persistent URL-safe base64 VAPID public key | Paired with `VAPID_PRIVATE_KEY`. |
| **`VAPID_SUBJECT`** | `mailto:<operational-contact@domain>` or `https://<domain>` | Strictly required in production (`VAPID_MISCONFIGURED` if missing/placeholder). |
| **`CLOUDINARY_CLOUD_NAME`** | Cloudinary cloud name | Non-secret account identifier. |
| **`CLOUDINARY_API_KEY`** | Cloudinary API key | Paired with `CLOUDINARY_API_SECRET`. |
| **`PORT`** | Injected by host (e.g., `8080` or `3000`) | `server.ts` binds `0.0.0.0:${process.env.PORT || 3000}`. |

---

## 4. Firebase Admin ADC & Cross-Project Access to Cloud Firestore

`server.ts` automatically detects Cloud Run (`K_SERVICE` / `K_REVISION`) + `NODE_ENV=production` and initializes `firebase-admin` using **Application Default Credentials (`applicationDefault()`)** with `projectId: "awku-mardan"`. No `FIREBASE_SERVICE_ACCOUNT_JSON` secret or private key file is required in production.

- **Cloud Run ADC (`cloud_run_adc`):** Grant the Cloud Run runtime service account attached to your hosted backend **`roles/datastore.user`** (Cloud Datastore User) and **`roles/firebaseauth.admin`** on Firebase project **`awku-mardan`**.
- **Cross-project Cloud Run Hosting:** When hosted in a separate Google Cloud project from `awku-mardan`, grant that Cloud Run runtime service account principal (`<service-account>@...gserviceaccount.com`) **`roles/datastore.user`** in `awku-mardan` IAM directly — do **not** generate or upload static service-account private keys.
- **Genuine Health Verification:** `GET /api/health` performs a bounded Firestore Admin SDK read against `notificationSchedulerState/runtime` and explicitly distinguishes `initialized`, `firestoreConnected`, `firestoreHealthy`, and `firestoreStatus` (`verified`, `permission_denied`, `unavailable`, `resource_exhausted`, `deadline_exceeded`). Production reports `status: "degraded"` whenever Admin Firestore verification fails.
- **No scheduler-specific IAM roles, no OIDC invoker service account, and no Cloud Scheduler API are required.**
- If `adminDb` is unavailable in production, `POST /api/notifications/scheduler/tick` fails closed with HTTP `503 ADMIN_DB_UNAVAILABLE` rather than silently returning an empty HTTP `200`.

---

## 5. Manual Setup Guide — Free External Scheduler (`cron-job.org`)

> **Existing Secret Rule:** If you have already saved `NOTIFICATION_CRON_SECRET` and `SCHEDULER_AUTH_MODE=secret` in Google AI Studio's **Secrets** panel, **reuse that exact same secret** in `cron-job.org` (`X-Cron-Secret`). Do **not** generate a second secret or overwrite the existing one.  
> **Redeployment Required:** Saving a secret in Google AI Studio updates the development runtime, **not** an already-deployed Cloud Run revision. Always perform a **fresh Publish / Redeploy** after adding or updating Secrets so the deployed Express backend receives the updated `process.env` values.

Follow these exact steps after publishing/redeploying your updated application to `https://awkumclass.ai.studio`:

1. **Verify Secrets in Google AI Studio (Settings → Secrets):**
   - `NOTIFICATION_CRON_SECRET` = `<your existing 64-character random secret>` (server-side only; never `VITE_` prefix, never commit to Git, never put in URLs)
   - `SCHEDULER_AUTH_MODE` = `secret` *(defaults to `secret` if omitted; never use `SCHEDULER_AUTH`)*
   - Alongside your existing `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `FIREBASE_PROJECT_ID`, and `NODE_ENV=production`.
   - *(Only if provisioning a brand-new environment from scratch without an existing secret, generate one locally via `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.)*

2. **Publish / Redeploy the application** so the live production backend starts with your saved Secrets injected into `process.env`.

3. **Verify `GET https://awkumclass.ai.studio/api/health`** before creating the cron job:
   ```bash
   curl -s https://awkumclass.ai.studio/api/health
   ```
   Confirm the JSON response includes:
   - `"status": "healthy"`
   - `"firebaseAdmin.credentialSource": "cloud_run_adc"`
   - `"firebaseAdmin.firestoreConnected": true`
   - `"firebaseAdmin.firestoreHealthy": true`
   - `"firebaseAdmin.firestoreStatus": "verified"`
   - `"schedulerMode": "external_cron_job"`
   - `"schedulerAuthMode": "secret"`
   - `"schedulerAuthConfigured": true`
   - `"backgroundTickerEnabled": false`
   - `"clientPollingAuthoritative": false`
   - `"webPushConfigured": true`
   - `"firebaseAdminFirestoreMode": "admin_sdk"`

   Also confirm unauthenticated calls fail closed with HTTP `401`:
   ```bash
   curl -i -X POST https://awkumclass.ai.studio/api/notifications/scheduler/tick
   ```

4. **Log in to your free account on `https://cron-job.org/`** (no credit card or debit card required) and click **"Create cronjob"**.

5. **Set Title:** `AWKUM ClassHub Notification Scheduler`.

6. **Set URL:** `https://awkumclass.ai.studio/api/notifications/scheduler/tick`  
   *(Always use `https://`. Never put the secret in the URL query string — query secrets are rejected with HTTP `401 QUERY_SECRET_FORBIDDEN`.)*

7. **Set Execution Schedule:** **Every 1 minute** (`* * * * *`).

8. **Set Timezone:** `Asia/Karachi`.  
   *(All reminder timing is also calculated authoritatively on the server in `Asia/Karachi` PKT.)*

9. **Set HTTP Request Method:** `POST`.

10. **Add Custom Request Headers** (under the **Advanced** tab):
    - Header 1: `X-Cron-Secret` = `<your exact existing NOTIFICATION_CRON_SECRET from Google AI Studio Secrets>`
    - Header 2: `Content-Type` = `application/json`

11. **Set Request Body:** `{}`

12. **Set Request Timeout:** **30 seconds** (maximum allowed on free `cron-job.org`; the server intentionally caps each tick at **20 seconds** and persists any remaining backlog in Firestore to resume cleanly on the next minute's tick).

13. **Enable Failure Email Notifications** in `cron-job.org` so you are alerted immediately if the job returns errors or gets auto-disabled.

14. **Save and run one manual test execution** from the `cron-job.org` dashboard (or test once via `curl`):
    ```bash
    curl -i -X POST https://awkumclass.ai.studio/api/notifications/scheduler/tick \
      -H "Content-Type: application/json" \
      -H "X-Cron-Secret: <YOUR_EXISTING_NOTIFICATION_CRON_SECRET>" \
      -d '{}'
    ```

15. **Verify HTTP `200` response and inspect `/api/health` + server logs:**
    - Confirm the tick returned HTTP `200` with `"success": true`, `"processingDurationMs"` well under `20000`, and `"hasMoreWork": false` (or `true` when draining a large batch).
    - Re-check `GET https://awkumclass.ai.studio/api/health` and confirm `lastSuccessfulSchedulerTickAt` is populated and `lastSchedulerTickStatus` is `"ok"`.
    - Confirm **zero** secrets, VAPID private keys, or push endpoints appear in responses or logs.

---

## 6. Operational Warnings & Free-Tier `cron-job.org` Limitations

- **30-Second Execution Limit:** `cron-job.org` terminates HTTP requests that take longer than 30 seconds. AWKUM ClassHub enforces a 20-second batch budget (`DEFAULT_SCHEDULER_MAX_PROCESSING_MS = 20000`) and persists remaining work in Firestore (`notificationSchedulerLog`) so the next minute's tick continues cleanly without dropping or duplicating alerts.
- **Exact-Second Punctuality Not Guaranteed:** On free external cron services, a 1-minute schedule may fire a few seconds early/late or experience occasional jitter. AWKUM ClassHub's PKT reminder windows (15-minute delivery windows with atomic Firestore deduplication) are designed to absorb normal external cron jitter without missing or duplicating reminders.
- **Automatic Disable After Repeated Failures:** `cron-job.org` automatically disables a cronjob if it fails repeatedly (e.g., if `NOTIFICATION_CRON_SECRET` is rotated on the server without updating `cron-job.org`, or if the host is down). Always keep failure email alerts enabled in `cron-job.org` and check `GET /api/health` (`lastSuccessfulSchedulerTickAt`).
- **Secret Rotation Discipline:** Never put `NOTIFICATION_CRON_SECRET` in URLs, client code, `VITE_*` variables, or Git commits. When rotating the secret, update both the server environment variable and the `X-Cron-Secret` header in `cron-job.org`.
- **Single Logical Job:** Configure **exactly one** `cron-job.org` job pointing to `/api/notifications/scheduler/tick`. Even if two ticks overlap temporarily, atomic Firestore lease transactions prevent duplicate delivery.
- **Push Delivery Semantics & Real-Device Testing:** Server logs and `notificationLogs` record `accepted_by_push_service` when the Web Push service (FCM/Mozilla/Apple) returns HTTP 2xx — this confirms handoff to the push service, not guaranteed Android/iOS OS banner rendering (which can be affected by Doze/battery saver or OS notification settings). After deploying and enabling `cron-job.org`, verify real closed-tab delivery on a physical Android phone.

---

## 7. Local Verification Commands (Non-Production)

```bash
# 1. TypeScript type-check (0 errors required)
npm run lint

# 2. Production frontend build into dist/
npm run build

# 3. Full automated test suite
npx tsx --test src/lib/__tests__/*.test.ts
```

---

## 8. Firestore Rules & Indexes Deployment (Owner Execution)

When deploying updated security rules to Firebase (`awku-mardan`):

```bash
firebase deploy --only firestore:rules,firestore:indexes --project awku-mardan
```

---

## 9. Rollback & Incident Controls

1. **Pause Automated Notifications Immediately:** Disable the job inside the `cron-job.org` dashboard (takes effect immediately; no code redeploy needed).
2. **Rotate Compromised Cron Secret:** Generate a new `NOTIFICATION_CRON_SECRET`, update the server environment variable, restart/redeploy, and update the `X-Cron-Secret` header in `cron-job.org`.
3. **Application Rollback:** Revert to the previous known-good deployment revision in your hosting console and redeploy `firestore.rules` if needed.
