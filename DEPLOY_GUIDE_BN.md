# EggplantCare AI v9 — A থেকে Z deploy নির্দেশনা (বাংলা)

> **2026-12 আপডেট:** Hugging Face-এ Docker Space এখন PRO ($9/মাস) ছাড়া বানানো যায় না। তাই সহজ পথ: **laptop-ই model server** — `eggplantcare-backend/LAPTOP_SERVER.md` (বা root-এর `START_HERE.md`) দেখো। এক command-এ local run (`python laptop.py local`), deploy (`python laptop.py deploy`) আর live model (`python laptop.py online`)। নিচের ধাপ ৫ (HF Space) এখন শুধু PRO থাকলে কাজে লাগবে।

এই guide মেনে চললে পুরো system live হবে:

| অংশ | Repo | কোথায় চলবে | খরচ |
|---|---|---|---|
| Web app (কৃষক/ব্যবহারকারী) | `eggplantcare-frontend` → `apps/web` | Cloudflare Pages | বিনামূল্যে |
| Admin console | `eggplantcare-frontend` → `apps/admin` | Cloudflare Pages (আলাদা project) | বিনামূল্যে |
| Backend API | `eggplantcare-backend` → `worker/` | Cloudflare Workers | বিনামূল্যে |
| Model server (Python, ONNX) | `eggplantcare-backend` → `inference-service/` | Hugging Face Space (Docker, CPU) | বিনামূল্যে |
| Login + database | — | Firebase Auth + Firestore (Spark plan) | বিনামূল্যে |
| Model ফাইল (ONNX) | — | Hugging Face private model repo | বিনামূল্যে |

> **কেন model server Cloudflare-এ না?** Cloudflare Workers-এ Python/ONNX Runtime দিয়ে ১৪০ MB-এর তিনটি CNN চালানো যায় না (CPU-time ও size limit)। তাই model server Hugging Face Space-এ, বাকি সব Cloudflare-এ। চাইলে পরে Cloudflare Containers (paid plan)-এ একই Docker image চালানো যায়।

> **ছবি কোথায় যায়?** Default (`IMAGE_STORAGE = "none"`): browser ছবিটা সরাসরি Worker-এ পাঠায়, model ফল দেয়, ছবি **সংরক্ষিত হয় না** — history-তে শুধু ছোট preview থাকে। এতে Firebase Storage লাগে না, তাই card ছাড়া free Spark plan-এ চলে। (Firebase Storage এখন Blaze plan ছাড়া ব্যবহার করা যায় না। Blaze থাকলে `IMAGE_STORAGE = "firebase"` দিলে আসল ছবি সংরক্ষিত থাকবে — অংশ ১৫ দেখো।)

সময় লাগবে মোটামুটি ১.৫–২ ঘণ্টা। প্রতিটি ধাপ শেষে দেওয়া "✅ যাচাই" অবশ্যই করবে।

---

## ০. যা লাগবে

- Account: GitHub, Cloudflare, Google (Firebase), Hugging Face
- তোমার laptop-এ: Node.js 22, pnpm (`npm i -g pnpm`), git, (optional) Python 3.11
- Google Drive-এ তোমার `BI-EDE_Research` folder (T3 seed-42 checkpoint ও `frozen_ensemble_report.json`)

একটা লম্বা random token বানিয়ে রাখো (model server ও Worker দুই জায়গায় একই লাগবে):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

এটাকে নিচে **INFERENCE_TOKEN** বলা হবে। কোথাও publish করবে না।

---

## ১. দুইটা GitHub repo

ZIP-এ দুইটা folder আছে — দুটো আলাদা repo হবে (private রাখতে পারো):

```bash
cd eggplantcare-frontend
git init && git add . && git commit -m "EggplantCare frontend v9"
git branch -M main
git remote add origin https://github.com/<তোমার-username>/eggplantcare-frontend.git
git push -u origin main

cd ../eggplantcare-backend
git init && git add . && git commit -m "EggplantCare backend v9"
git branch -M main
git remote add origin https://github.com/<তোমার-username>/eggplantcare-backend.git
git push -u origin main
```

✅ যাচাই: GitHub → Actions-এ দুই repo-র CI সবুজ (frontend 17 test + build; backend Worker 67 test + inference 57 test)।

---

## ২. Firebase (login + database)

1. https://console.firebase.google.com → **Add project** (Google Analytics লাগবে না)। আগের project থাকলে সেটাই চলবে।
2. **Build → Authentication → Get started → Sign-in method → Email/Password → Enable।**
3. **Build → Firestore Database → Create database** → production mode → কাছের location (যেমন `asia-south1`)।
4. **Project settings (⚙️) → General → Your apps → Web (`</>`)** → app register করো → `firebaseConfig`-এর মানগুলো কপি করে রাখো (apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId)।
5. Rules ও index deploy (backend repo থেকে):

```bash
cd eggplantcare-backend
npm install -g firebase-tools
firebase login
cp .firebaserc.example .firebaserc          # ফাইল খুলে YOUR_FIREBASE_PROJECT_ID বদলাও
firebase deploy --only firestore:rules,firestore:indexes
```

(Storage ব্যবহার না করলে `storage` deploy লাগবে না।)

✅ যাচাই: Firestore → Rules-এ `models`, `settings`, `modelSecrets`, `modelEvents` match দেখা যাচ্ছে; Indexes ট্যাবে ৪টা index "Building/Enabled"।

---

## ৩. Worker-এর service account

Worker server-side থেকে Firestore-এ scan record লেখে।

1. https://console.cloud.google.com → উপরে তোমার Firebase project বেছে নাও।
2. **IAM & Admin → Service Accounts → Create service account** → নাম `eggplantcare-worker`।
3. Role: **Cloud Datastore User** (Firebase Storage ব্যবহার করলে আরেকটা: **Storage Object Viewer**)।
4. Account খুলে **Keys → Add key → Create new key → JSON** → download।

এই JSON ফাইলের দুটো মান লাগবে: `client_email` আর `private_key`। ফাইলটা কখনো GitHub/ZIP-এ দেবে না।

---

## ৪. Model export (Colab, ১৫–২০ মিনিট)

`eggplantcare-backend/model-export/README.md`-এর Colab cell হুবহু চালাও। সংক্ষেপে:

1. Colab → নতুন notebook → Runtime: CPU।
2. বাম পাশের Files-এ `model-export/export_app_bundle.py` upload করো।
3. Cell-এ তিনটি path ঠিক করো: `ROOT` (Drive-এর `BI-EDE_Research`), `report` (`frozen_ensemble_report.json`), `parity` (পাবলিক dataset-এর ২০–৪০টা ছবি — **field test ছবি নয়**)।
4. চালানোর পর প্রতিটা backbone-এর লাইনে `ONNX vs PyTorch max |Δp|` ১e-4-এর কম হতে হবে।
5. Checkpoint-এর SHA-256 তোমার `master_inventory_corrected_v1.json`-এর সাথে মিলিয়ে দেখো (seed 42, Challenge checkpoint)।
6. Hugging Face-এ private model repo-তে upload:
   - https://huggingface.co/settings/tokens → **Write** token বানাও।
   - Colab-এ: `ex.upload_to_hub("/content/app_bundle", "<hf-username>/bi-ede-app-bundle", token="hf_...", private=True)`

✅ যাচাই: huggingface.co/<hf-username>/bi-ede-app-bundle-এ `model_manifest.json` ও তিনটা `.onnx` আছে; manifest-এ `profiles`: `t3_uniform`, `t3_weighted`, `t3_convnext`।

> Export-এর আগে পর্যন্ত চাইলে dummy model দিয়ে পুরো system test করতে পারো (অংশ ১৪)। App তখন লাল "Test model" সতর্কতা দেখাবে।

---

## ৫. Model server — Hugging Face Space

> ⚠️ Free account-এ এই ধাপ এখন `402 Payment Required` দেয় (Docker Space-এ PRO লাগে)। PRO না থাকলে এই ধাপ বাদ দাও, `LAPTOP_SERVER.md` অনুযায়ী `python laptop.py online` চালাও।

**সহজ উপায় (recommended): এক command-এ সব।** PowerShell-এ `eggplantcare-backend\inference-service` folder-এ গিয়ে:

```powershell
python tools/deploy_hf_space.py
```

Script টা HF **write** token চাইবে (paste করলে কিছু দেখাবে না, এটা স্বাভাবিক), তারপর নিজে নিজে:
- `<username>/bi-ede-app-bundle` repo-তে manifest + ৩টা ONNX আছে কিনা দেখবে
- Docker Space `bi-ede-inference` বানাবে (Public, free CPU)
- Variable `HF_BUNDLE_REPO`, Secret `HF_TOKEN` আর `INFERENCE_TOKEN` সেট করবে (`INFERENCE_TOKEN` একবার বানিয়ে `~/bi-ede-inference-token.txt`-এ রাখে)
- শুধু service code upload করবে (local/dummy bundle বা কোনো secret যায় না)
- build শেষ হওয়া পর্যন্ত অপেক্ষা করে `/health` (`dummy:false`) আর token দিয়ে `/predict` test করবে
- শেষে Worker-এর জন্য `AI_INFERENCE_URL` দেখাবে

আবার চালালে কিছু duplicate হয় না (একই Space update হয়, একই token থাকে)।

<details><summary>হাতে করতে চাইলে (UI দিয়ে)</summary>

1. https://huggingface.co/new-space → নাম `bi-ede-inference` → **SDK: Docker → Blank** → Hardware: **CPU basic (free)** → Visibility: **Public** (model ফাইল আলাদা private repo-তে, তাই Space public হলেও weight গোপন থাকে)।
2. **Space-এর** (model repo-র না) **Settings → Variables and secrets**:
   - Secret `INFERENCE_TOKEN` = একটা লম্বা random token (`python -c "import secrets; print(secrets.token_urlsafe(36))"`)
   - Secret `HF_TOKEN` = HF **Read** token (`hf_` দিয়ে শুরু)
   - Variable `HF_BUNDLE_REPO` = `<hf-username>/bi-ede-app-bundle`
3. Space-এ শুধু এগুলো upload করো: `app/`, `tools/`, `Dockerfile`, `requirements.txt`, `README.md`, `.dockerignore`, `bundle/README.md`। Local `bundle/`-এর dummy ONNX আর `tests/` দিও না।
4. Build শেষে **Logs**-এ `Loaded bundle biede-T3-best_challenge-seed42-…` দেখা যাবে।

</details>

✅ যাচাই: browser-এ `https://<hf-username>-bi-ede-inference.hf.space/health` → `"ok":true`, `"dummy":false`, `"profiles":["t3_uniform","t3_weighted","t3_convnext"]`।

> Free Space কিছুক্ষণ ব্যবহার না হলে ঘুমিয়ে যায়; প্রথম request-এ ৩০–৬০ সেকেন্ড লাগতে পারে। Defense-এর ১০ মিনিট আগে `/health` একবার খুলে রাখো।

---

## ৬. Backend API — Cloudflare Worker

```bash
cd eggplantcare-backend/worker
npm install
npx wrangler login                  # browser-এ Cloudflare-এ allow করো
```

`wrangler.toml` খুলে `[vars]` বদলাও:

```toml
FIREBASE_PROJECT_ID = "<তোমার-firebase-project-id>"
FIREBASE_STORAGE_BUCKET = "<project>.firebasestorage.app"   # Storage না থাকলে যেমন আছে রেখে দাও
IMAGE_STORAGE = "none"
ALLOWED_ORIGINS = "http://localhost:5173,http://localhost:5174"   # অংশ ৮-এ Pages URL যোগ করবে
```

Secrets (প্রতিটা command চালিয়ে মান paste করো):

```bash
npx wrangler secret put FIREBASE_CLIENT_EMAIL     # JSON-এর client_email
npx wrangler secret put FIREBASE_PRIVATE_KEY      # JSON-এর private_key — "-----BEGIN ... \n...-----END PRIVATE KEY-----\n" পুরো লাইনটা যেমন আছে
npx wrangler secret put AI_INFERENCE_URL          # https://<hf-username>-bi-ede-inference.hf.space/predict
npx wrangler secret put AI_INFERENCE_TOKEN        # অংশ ০-এর token
npx wrangler deploy
```

Deploy শেষে URL দেখাবে, যেমন `https://eggplantcare-api.<account>.workers.dev`।

✅ যাচাই: `https://eggplantcare-api.<account>.workers.dev/api/health` →
`aiConfigured: true`, `databaseConfigured: true`, `imageStorage: "none"`, `registry: "empty"`।
`/api/model` → `reachable: true` ও bundle-এর তথ্য।

> চাইলে CLI-এর বদলে Cloudflare dashboard → Workers & Pages → Create → Import a repository → `eggplantcare-backend`, root directory `worker` দিয়েও deploy করা যায়; secrets তখন dashboard-এর Settings → Variables and Secrets-এ দেবে।

---

## ৭. Frontend — Cloudflare Pages (দুইটা project, একই repo)

Cloudflare dashboard → **Workers & Pages → Create → Pages → Import an existing Git repository** → `eggplantcare-frontend`।

**Project ১: web** (নাম যেমন `eggplantcare`)

| Setting | মান |
|---|---|
| Framework preset | None |
| Build command | `pnpm --filter @eggplant/web build` |
| Build output directory | `apps/web/dist` |
| Root directory | (ফাঁকা) |

**Project ২: admin** (নাম যেমন `eggplantcare-admin`) — একই repo, শুধু:

| Setting | মান |
|---|---|
| Build command | `pnpm --filter @eggplant/admin build` |
| Build output directory | `apps/admin/dist` |

**দুই project-এই Environment variables (Production):**

```
NODE_VERSION = 22
PNPM_VERSION = 9.15.0
VITE_API_BASE_URL = https://eggplantcare-api.<account>.workers.dev
VITE_FIREBASE_API_KEY = ...
VITE_FIREBASE_AUTH_DOMAIN = <project>.firebaseapp.com
VITE_FIREBASE_PROJECT_ID = <project>
VITE_FIREBASE_STORAGE_BUCKET = <project>.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID = ...
VITE_FIREBASE_APP_ID = ...
```

(Optional) Settings → Builds → **Build watch paths**: web-এ `apps/web/*`, `packages/*`; admin-এ `apps/admin/*`, `packages/*` — তাহলে একটার পরিবর্তনে অন্যটা আবার build হবে না।

✅ যাচাই: `https://eggplantcare.pages.dev` ও `https://eggplantcare-admin.pages.dev` খোলে। (এখনো login কাজ করবে না — পরের ধাপ।)

---

## ৮. দুই domain-কে অনুমতি দাও

1. **Worker CORS:** `worker/wrangler.toml`-এ

```toml
ALLOWED_ORIGINS = "https://eggplantcare.pages.dev,https://eggplantcare-admin.pages.dev"
```

   তারপর `npx wrangler deploy`। (Custom domain থাকলে সেটাও কমা দিয়ে যোগ করো; শেষে `/` দেবে না।)
2. **Firebase Auth:** Authentication → Settings → **Authorized domains → Add domain** → `eggplantcare.pages.dev` এবং `eggplantcare-admin.pages.dev`।

✅ যাচাই: web app-এর উপরে ডানে সবুজ "Model connected"।

---

## ৯. Admin account বানাও

1. Web app-এ **Sign in → Create account** দিয়ে নিজের account খোলো।
2. Firebase → Authentication → Users → তোমার **User UID** কপি।
3. Firebase → Project settings → **Service accounts → Generate new private key** (এটা Firebase Admin SDK key — অংশ ৩-এর key নয়)।
4. Laptop-এ:

```bash
cd eggplantcare-backend/scripts
npm install
# macOS/Linux:
GOOGLE_APPLICATION_CREDENTIALS="/path/firebase-adminsdk.json" npm run set-admin -- <USER_UID>
# Windows PowerShell:
$env:GOOGLE_APPLICATION_CREDENTIALS="C:\path\firebase-adminsdk.json"; npm run set-admin -- <USER_UID>
```

5. এই key-টা কাজ শেষে মুছে ফেলো বা নিরাপদ জায়গায় রাখো। Admin user একবার sign out করে আবার sign in করবে।

✅ যাচাই: admin site-এ login → "Verified admin"।

---

## ১০. Model registry চালু করো (admin console → Models)

1. Admin → উপরের **Models** ট্যাব → **Add thesis models**।
   তিনটা মডেল যোগ হবে, আর **BI-EDE T3 Uniform Ensemble (v1.0.0)** সাথে সাথে active হবে — থিসিসের interface যেটা load করে।
2. প্রতিটা card-এ **Test** চাপো → ৭টা check সবুজ হতে হবে (health, model card, class order, profile, backbones, real bundle, test prediction)।
3. ভবিষ্যতে মডেল বদলাতে: অন্য card-এ **Activate** → Worker আবার test করে, pass করলে switch হয়। Web app ~৩০ সেকেন্ডের মধ্যে নতুন মডেল ব্যবহার করে। কে কখন বদলেছে "Change history"-তে থাকে; প্রতিটা scan-এ কোন মডেল উত্তর দিয়েছে তা সংরক্ষিত থাকে।

| Registry-তে মডেল | Profile | থিসিসের field macro-F1 |
|---|---|---|
| BI-EDE T3 Uniform Ensemble (default, primary) | `t3_uniform` | 45.46% |
| BI-EDE T3 Weighted Ensemble | `t3_weighted` | 61.80% |
| BI-EDE T3 ConvNeXt-Tiny | `t3_convnext` | 74.95% |

(সংখ্যাগুলো থিসিসের verified ফল: external field test, Challenge checkpoint, ৩ seed-এর গড়। App শুধু seed 42 চালায়।)

---

## ১১. শেষ smoke test

1. Web app → Analyze a leaf → পাবলিক dataset-এর একটা ছবি → ফল আসে; "Active model" strip-এ মডেলের নাম।
2. "Show where the models looked" → লাল overlay।
3. Scan history-তে নতুন scan (preview সহ)।
4. About the model → active model, থিসিসের ফলাফল টেবিল, H1–H3।
5. বাংলা বোতাম চাপো — সব লেখা বাংলায়।
6. Admin → Overview-তে scan count বাড়ে; Models-এ "Scans served" বাড়ে।

---

## ১২. ভবিষ্যতে নতুন মডেল যোগ করা

**(ক) একই bundle-এর অন্য profile** — admin → Register model → Endpoint: *Worker default*, Profile: যেমন `t3_weighted`।

**(খ) নতুন train করা মডেল (নতুন bundle)**
1. নতুন checkpoint থেকে `export_app_bundle.py` দিয়ে bundle → নতুন HF model repo।
2. নতুন একটা HF Space (একই `inference-service` code), `HF_BUNDLE_REPO` নতুন repo, নতুন `INFERENCE_TOKEN`।
3. Admin → **Register model** → Endpoint: *Custom* → Space URL + token → Save → **Test** → **Activate**।
পুরনো মডেল **Retire** করো (মুছলেও পুরনো scan-এর তথ্য থাকে)।

শর্ত: নতুন মডেলকেও ঠিক তিনটি class দিতে হবে — `healthy, fungal, mosaic_virus` (এই ক্রমে)। ভিন্ন class হলে code বদলাতে হবে।

---

## ১৩. Custom domain (optional)

Pages project → Custom domains → যেমন `eggplant.nayeem.live` ও `admin-eggplant.nayeem.live`। তারপর অংশ ৮-এর দুই জায়গায় (Worker `ALLOWED_ORIGINS` ও Firebase Authorized domains) নতুন domain যোগ করো।

---

## ১৪. Dummy model দিয়ে আগে test (optional)

Bundle তৈরির আগে plumbing test করতে চাইলে Space-এ secret/variable দাও: `ALLOW_DUMMY_BUNDLE=1`, আর `HF_BUNDLE_REPO` না দিয়ে Dockerfile build-এর আগে `python tools/make_dummy_bundle.py bundle` চালিয়ে `bundle/` folder commit করো। App তখন লাল "Test model" দেখাবে, admin-এ activate করতে "Activate anyway" লাগবে। আসল bundle দেওয়ার আগে `ALLOW_DUMMY_BUNDLE` মুছে দেবে।

Local-এ (laptop):

```bash
# terminal 1
cd eggplantcare-backend/inference-service && pip install -r requirements-dev.txt
python tools/make_dummy_bundle.py bundle-dummy
MODEL_BUNDLE_DIR=bundle-dummy ALLOW_DUMMY_BUNDLE=1 INFERENCE_TOKEN=localtoken uvicorn app.main:app --port 7860
# terminal 2
cd eggplantcare-backend/worker && npm install && cp .dev.vars.example .dev.vars && npm run dev      # http://localhost:8787/api/health
# terminal 3
cd eggplantcare-frontend && cp .env.example .env && pnpm install && pnpm dev:web                    # http://localhost:5173
```

---

## ১৫. Firebase Storage-এ ছবি রাখতে চাইলে (Blaze plan)

1. Firebase project → Upgrade → **Blaze** (free quota-র মধ্যে খরচ শূন্য, কিন্তু card লাগে)।
2. Build → Storage → Get started; `firebase deploy --only storage`।
3. Service account-এ **Storage Object Viewer** role যোগ।
4. `wrangler.toml`: `IMAGE_STORAGE = "firebase"` ও সঠিক `FIREBASE_STORAGE_BUCKET` → `npx wrangler deploy`।
History-তে তখন আসল ছবি দেখা যাবে এবং পরেও map তৈরি করা যাবে।

---

## ১৬. সমস্যা ও সমাধান

| দেখছ | কারণ / সমাধান |
|---|---|
| Header-এ "API offline" | `VITE_API_BASE_URL` ভুল, বা Worker deploy হয়নি। Pages-এ variable বদলালে **Retry deployment** লাগে। |
| Browser console-এ CORS error | Worker-এর `ALLOWED_ORIGINS`-এ ঠিক domain নেই (https সহ, শেষে / ছাড়া)। |
| `auth/unauthorized-domain` | Firebase Authorized domains-এ Pages domain যোগ করো। |
| `AI_NOT_CONFIGURED` | Worker secret `AI_INFERENCE_URL` নেই, বা active মডেলের custom endpoint খালি। |
| `INFERENCE_TIMEOUT` | Space ঘুমিয়ে ছিল — আবার চেষ্টা করো। |
| `INFERENCE_FAILED` (401) | Space-এর `INFERENCE_TOKEN` ও Worker-এর `AI_INFERENCE_TOKEN` এক নয়। |
| `MODEL_PROFILE_MISMATCH` | Space পুরনো code চালাচ্ছে বা bundle-এ সেই profile নেই — admin-এ Test দেখো। |
| Space log: `SHA-256 mismatch` / `classOrder ... does not match` | Bundle অসম্পূর্ণ বা ভুল — আবার export/upload। |
| `DATABASE_AUTH_FAILED` / `DATABASE_WRITE_FAILED` | `FIREBASE_PRIVATE_KEY` ভুলভাবে paste হয়েছে, বা Cloud Datastore User role নেই, বা project ID ভুল। |
| Admin-এ "Admin permission required" | অংশ ৯-এর script চালাও, তারপর sign out → sign in। |
| History-তে "index" error | Firestore index build শেষ হয়নি — কয়েক মিনিট অপেক্ষা। |
| `RATE_LIMITED` | এক মিনিটে ১০টার বেশি scan; `wrangler.toml`-এর `[ratelimits.simple]`-এ limit বাড়ানো যায়। |

---

## ১৭. থিসিসের সাথে সামঞ্জস্য (গুরুত্বপূর্ণ)

- App-এ দেখানো সব সংখ্যা থিসিসের verified ফল; app-এ upload করা ছবিতে কোনো accuracy মাপা হয়নি এবং মাপা উচিত নয়।
- App-এর ছবি কখনো training/validation/field test set-এ যাবে না।
- থিসিসে interface সম্পর্কে লেখা আছে "not deployed"। Submission-এর আগে live করলে §4.4.2-এর ঐ বাক্যটা হালনাগাদ করো (যেমন "a demonstration deployment on free cloud services was prepared for the defense; no user evaluation was performed")।
- Field label-এর ভাষা: "agricultural expert-assisted visual reassessment" — laboratory/pathologist confirmation দাবি কোরো না (app-এর লেখাও সেভাবেই বদলানো হয়েছে)।
