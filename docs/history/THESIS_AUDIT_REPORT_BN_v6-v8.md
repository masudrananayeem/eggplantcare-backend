# EggplantCare AI — Thesis-ভিত্তিক A–Z Audit (v5 → v6)

**তারিখ:** ৩০ নভেম্বর ২০২৬  
**যা audit করা হয়েছে:** `eggplantcare-ai-storage-db-audited-v5.zip`-এর সব ৫২টি ফাইল (web, admin, shared, Worker, Firebase rules/index, scripts, docs) এবং `BI_EDE_Master_Research_Architecture_V2.1.md`-এর সাথে interface-এর মিল।  
**মাপকাঠি:** (১) thesis protocol-এর সাথে বৈজ্ঞানিক সামঞ্জস্য, (২) data integrity ও security, (৩) কোড মান ও UX, (৪) Kaggle-only constraint।

> এই audit কোনো dataset, trained model বা field ছবি দেখে করা হয়নি। কোনো accuracy বা performance দাবি এখানে নেই।

---

## ১. সারাংশ

v5 একটি ভালো, নিরাপত্তা-সচেতন starter ছিল (Worker-only scan write, custom-claim admin, owner-only Storage)। কিন্তু এটি **তোমার thesis-এর model-এর জন্য বানানো ছিল না** — generic “disease detection” app ছিল। সবচেয়ে বড় সমস্যা:

1. App যে class দেখাত/আশা করত (Early blight, Leaf curl…) তা thesis-এর ৩টি class (Healthy, Fungal, Mosaic Virus)-এর সাথে মেলে না।
2. App ব্যবহারকারীকে **“plain background ব্যবহার করো”** বলত — অথচ thesis-এর মূল প্রশ্নই natural field background-এ model কেমন কাজ করে।
3. Ensemble (৩টি backbone + soft voting) দেখানোর বা কোন frozen model result দিয়েছে তা রেকর্ড করার কোনো ব্যবস্থা ছিল না।
4. কোনো model server বা Kaggle থেকে model আনার পথ ছিল না; docs-এ Colab-এর কথা ছিল (protocol-এ Colab নিষিদ্ধ)।
5. CSV export ভাঙা ছিল (সব row এক লাইনে)।

v6-এ এগুলো ঠিক করা হয়েছে এবং নিচের সব পরিবর্তন build ও test করে যাচাই করা হয়েছে (অংশ ৭)।

---

## ২. Thesis alignment findings

| # | গুরুত্ব | সমস্যা (v5) | কেন thesis-এর জন্য সমস্যা | v6-এ সমাধান |
|---|---|---|---|---|
| T1 | Critical | README/contract example “Early blight”; Library-তে Early blight, Leaf spot, Leaf curl | Protocol §1: শুধু Healthy(0)/Fungal(1)/Mosaic Virus(2)। ভুল class দেখালে examiner-এর কাছে app ও thesis আলাদা মনে হবে | `thesis.ts`-এ এক জায়গায় 3-class taxonomy; Library নতুন করে লেখা; Worker অন্য class পেলে **reject** করে (save করে না) |
| T2 | Critical | “Use a plain background” photo tip | Thesis target domain = natural field background। App user-কে source-domain-এর মতো ছবি তুলতে বলছিল — thesis-এর গল্পের বিপরীত, এবং S1.08 অনুযায়ী deployment input spec আসবে collection protocol থেকে | `DEPLOYMENT_INPUT_SPEC` (draft): এক পাতা, পুরো পাতা frame-এ, field background ঠিক আছে, edit/filter নয়। Stage 1-এ lock হলে এক ফাইলে বদলাবে |
| T3 | Critical | Closed-set সীমাবদ্ধতা অনুল্লেখিত | Model সবসময় ৩টির একটি বলবে — White Mold, Wilt, pest damage বা অন্য গাছের ছবিতেও। User ভুল সিদ্ধান্ত নিতে পারে | প্রতিটি result-এ closed-set warning; Library-তে “Not covered by this model” অংশ |
| T4 | Major | শুধু একটি “confidence” | Thesis-এর contribution হলো ৩ backbone + uniform soft voting; examiner ensemble behaviour দেখতে চাইবে | ৩ class-এর fused probability, প্রতিটি backbone-এর probability table, fusion method, “Models disagree” flag |
| T5 | Major | Scan record-এ model version নেই | কোন frozen checkpoint result দিয়েছে প্রমাণ করা যায় না (protocol §4.4 reproducibility) | প্রতিটি scan-এ bundle ID, regime, checkpoint policy, seed, manifest SHA-256 ও ছবির SHA-256 |
| T6 | Major | “Model confidence” লেবেল | Softmax output calibrated নয় (protocol §9.1 calibration আলাদা বিষয়) | “Fused probability” + স্পষ্ট নোট; “low probability” flag শুধু display heuristic, env দিয়ে বদলানো যায়, test set-এ tune করা নিষেধ লেখা আছে |
| T7 | Major | Train/serve preprocessing মেলানোর কোনো ব্যবস্থা নেই | Resize/padding/EXIF আলাদা হলে app-এর result thesis model থেকে ভিন্ন হবে | `inference-service`: preprocessing manifest থেকে **বাধ্যতামূলক** (default নেই), EXIF transpose, এবং Kaggle-এ training code দিয়ে তৈরি reference-এর সাথে **parity check** |
| T8 | Major | Docs-এ “Colab model” | Protocol: Colab/paid compute নিষেধ | Kaggle export script (`kaggle/export_app_bundle.py`); docs থেকে Colab সরানো |
| T9 | Major | App uploads ও research data-র সম্পর্ক অনির্ধারিত | Protocol §4.8: target/test data isolation; app ছবি test set-এ ঢুকলে বা সেগুলো দেখে tuning হলে leakage | Model page ও admin-এ স্পষ্ট নীতি: app ছবি training/validation/field-test-এ যাবে না; SHA-256 দিয়ে পরে overlap যাচাই করা যায় (S1.09-এর মতো) |
| T10 | Major | Accuracy দেখানোর জায়গা অনিয়ন্ত্রিত | Pilot বা app usage থেকে সংখ্যা দেখালে protocol ভঙ্গ | `MODEL_CARD.evaluation = null`; UI বলে “Stage 5-এর frozen result-এর আগে কোনো সংখ্যা নয়” |
| T11 | Major | যেকোনো model লাগালে result আসল মনে হতো | Demo-তে ভুল model ভুলবশত দেখানো যায় | Dummy bundle `dummy: true` চিহ্নিত; server opt-in ছাড়া চালায় না; web/admin-এ লাল “Test model” warning |
| T12 | Minor | Admin breakdown সর্বশেষ ১০০ scan-এর sample | Sample-কে সম্পূর্ণ distribution ভাবার ঝুঁকি | Firestore count aggregation দিয়ে **সঠিক** class-wise total; “prediction count, diagnosis নয়” নোট |

## ৩. Data integrity ও security findings

| # | গুরুত্ব | সমস্যা (v5) | সমাধান (v6) |
|---|---|---|---|
| S1 | Major | Browser ছবি Storage-এ upload করত **এবং** আলাদা base64 কপি Worker-এ পাঠাত; Worker base64-টা analyze করত কিন্তু record-এ Storage path রাখত — দুটো একই ফাইল কিনা যাচাই ছিল না। Upload data ~২.৩ গুণ | Worker নিজে Storage থেকে ঠিক সেই object (pinned generation) পড়ে; request body শুধু `{ imagePath }`। Farmer-এর mobile data খরচও কমে |
| S2 | Major | `leaf-images` overwrite করা যেত | Storage rule: create-once, update নিষেধ, delete শুধু owner (ব্যর্থ scan cleanup) |
| S3 | Major | Inference response-এ যেকোনো class/মান গ্রহণ | Contract v2: class order হুবহু, probability ∈ [0,1], যোগফল ১ ± ০.০০১, member সংখ্যা সীমিত |
| S4 | Minor | Retry-তে duplicate scan | Deterministic scan ID (uid + path-এর SHA-256) → দ্বিতীয়বার 409 |
| S5 | Minor | `users` document-এ type/length validation নেই | Rules-এ প্রতিটি field-এর type ও সর্বোচ্চ দৈর্ঘ্য; profile photo URL শুধু Firebase Storage domain |
| S6 | Minor | Rate limit নেই | Optional Cloudflare rate-limit binding (`wrangler.toml`-এ commented) |
| S7 | Minor | Error string-matching দিয়ে map | `ApiError(status, code, message)` |
| S8 | Minor | Disallowed origin-এ ফাঁকা CORS header | Header বাদ দেওয়া হয় |
| S9 | Minor | Model server-এ decompression bomb/format সুরক্ষা প্রযোজ্য ছিল না (server ছিলই না) | ৬০ MP-এর বেশি reject, শুধু JPEG/PNG/WebP, token আবশ্যক, hash mismatch-এ start হয় না |

## ৪. Frontend/UX findings

| # | সমস্যা (v5) | সমাধান (v6) |
|---|---|---|
| F1 | **CSV export bug:** `join("\\n")` → সব row এক লাইনে, BOM ভাঙা | ঠিক করা হয়েছে; formula-injection guard; class probability, flags, bundle, image SHA column |
| F2 | ২৫৪ লাইনের এক ফাইলে পুরো app (minified-style) — thesis appendix/code review-তে পড়া কঠিন | pages/ ও components/-এ ভাগ, readable formatting |
| F3 | ৭৫৯ kB-এর একটি JS bundle | Lazy route + vendor chunk; প্রথম app chunk ৪৮ kB |
| F4 | History search শুধু current page-এ | Server-side class filter (Firestore index সহ) |
| F5 | Scan-এর বিস্তারিত বা সংরক্ষিত ছবি দেখার উপায় নেই | Detail dialog: ছবি + পুরো ensemble breakdown + SHA-256 |
| F6 | Status শুধু page load-এ একবার check | Service context; tab-এ ফিরে এলে আবার check; dummy/unreachable আলাদা দেখায় |
| F7 | Firebase error code সরাসরি দেখাত | সহজ ভাষার message |
| F8 | অব্যবহৃত `recharts`, font তিনবার load, duplicate “Profile settings” menu | সরানো হয়েছে |
| F9 | Accessibility ঘাটতি | Skip link, aria-label, progress `meter` role, focus style |
| F10 | Upload-এর ধাপ বোঝা যেত না | “Uploading…” / “Running the three models…” + cold-start নোট; drag-and-drop |

Admin: সঠিক class total, model bundle panel, class-order mismatch warning, Storage status card, class filter, page বদলালে overview আর reload হয় না, ৬টি card-এর জন্য 3×2 grid।

## ৫. Protocol (v2.1) নিয়ে interface-সংশ্লিষ্ট পর্যবেক্ষণ

এগুলো protocol document-এ যোগ করার প্রস্তাব; app কোডে নয়।

1. **Deployment checkpoint আগেই ঘোষণা করো (S4.07):** Freeze record-এ লিখে রাখো app কোন regime/checkpoint/seed/fusion serve করবে। Thesis-এর primary analysis ৩ seed-এর গড়; app একটি seed চালাবে — এটা আগে থেকে ঠিক না থাকলে পরে “ভালো seed বেছে নিয়েছি” প্রশ্ন উঠবে।
2. **Deployment-equivalence gate (Stage 4/6):** ONNX export-এর পর PyTorch বনাম ONNX max |Δp| ≤ 1e-4 এবং service-side parity PASS — এটিকে quality gate-এ যোগ করো। এতে Figure F07 (inference architecture) ও আসল app একই pipeline বর্ণনা করবে।
3. **Hosting বনাম Kaggle-only:** Frozen model দিয়ে demo চালানো research computation নয়, কিন্তু protocol-এ স্পষ্ট লেখা নেই। Supervisor-এর কাছ থেকে লিখিত সিদ্ধান্ত নাও (যেমন free CPU Hugging Face Space)। App-এর latency §9.5-এর efficiency benchmark হিসেবে report করা যাবে না (hardware আলাদা)।
4. **App-collected ছবি:** কখনো locked field test set-এ যাবে না। যদি পরে নতুন external cohort হিসেবে ব্যবহার করতে চাও (protocol §9-এ “fresh holdout” লাগলে কাজে আসতে পারে), তাহলে consent, pathologist label, plant ID এবং নতুন protocol amendment লাগবে — v6-এর SHA-256 রেকর্ড এই কাজে সাহায্য করবে।
5. **Fungal class-এর সংখ্যা সীমান্তে:** Candidate count অনুযায়ী Leaf Spot ≈ ৬০২; ১৫% validation ≈ ৯০ → selection ৬০ + fusion ৩০ — ঠিক protocol-এর minimum-এ। Group-aware split হলে প্রায় নিশ্চিতভাবে নিচে নামবে। তাই S1.11-এর grouped out-of-fold fusion fallback-এর GPU budget এখনই ধরে রাখো। Internal test-এ Fungal ≈ ৯০ হওয়ায় class-wise CI চওড়া হবে — §9.4-এর CI simulation-এ এটা দেখাও।
6. **Class text lock:** Pathologist-এর লিখিত উত্তর (S1.07) আসার পর `thesis.ts`-এর Fungal ও Mosaic বর্ণনা চূড়ান্ত করো; এখনকার লেখা ইচ্ছাকৃতভাবে সাধারণ ও শর্তসাপেক্ষ।

## ৬. এখনো বাকি / সীমাবদ্ধতা (সৎভাবে)

- Firebase emulator দিয়ে rules test চালানো যায়নি (এই পরিবেশে emulator download block)। Rules syntax সাবধানে লেখা হয়েছে, কিন্তু deploy-এর পর একটি real account দিয়ে test করতে হবে।
- Live Firebase, Cloudflare বা Hugging Face-এ deploy করা হয়নি; real Storage থেকে পড়ে end-to-end scan চালানো হয়নি (এই অংশ mock দিয়ে test করা)।
- `kaggle/export_app_bundle.py` চালানো হয়নি (এখানে PyTorch নেই)। প্রথম Kaggle run-কে test হিসেবে ধরো।
- Bangla UI নেই; farmer-দের জন্য পরের ধাপে যোগ করা যায়।
- User-এর নিজের scan delete করার ব্যবস্থা, image retention policy ও monitoring নেই।

## ৭. যা সত্যিই চালিয়ে যাচাই করা হয়েছে

| যাচাই | ফল |
|---|---|
| মূল v5 `pnpm build` (baseline) | সফল (তাই v6-এর পরিবর্তন regression নয়) |
| v6 `pnpm build` (web + admin, `tsc -b` সহ) | সফল |
| Backend `tsc --noEmit` | সফল |
| Backend vitest (contract, image, Firestore encoding, পুরো `POST /api/scans` mocked Google API সহ) | ২৪/২৪ pass |
| Inference service pytest (preprocessing, EXIF, bomb guard, hash tamper, class order, fusion, API) | ২৭/২৭ pass |
| Cross-service contract: Python service-এর আসল output Worker-এর validator-এ | pass |
| `wrangler deploy --dry-run` (rate-limit binding সহ) | সফল bundle |
| Local run: inference service + `wrangler dev` Worker → `/api/health`, `/api/model` | কাজ করেছে |
| Headless Chrome screenshot (desktop + mobile, web + admin) | Layout যাচাই, runtime error নেই (শুধু sandbox-এ Google Fonts block) |

---

## ৮. দ্বিতীয় পর্যালোচনা (v6 → v7)

v6 আবার পরীক্ষা করে যা পাওয়া গেছে এবং ঠিক করা হয়েছে:

| # | ধরন | পাওয়া গেছে | v7-এ সমাধান |
|---|---|---|---|
| R1 | Bug | Model server-এ খারাপ EXIF থাকা ছবি 500 error দিত | 422 “could not read image orientation” |
| R2 | Performance | Inference event loop আটকে রাখত — scan চলার সময় `/health` সাড়া দিত না | CPU কাজ আলাদা thread-এ |
| R3 | Privacy | User নিজের scan/ছবি মুছতে পারত না | Worker `DELETE /api/scans/:id` (মালিকানা যাচাই) + browser ছবি মোছে |
| R4 | UX (কৃষক) | পুরো app শুধু ইংরেজিতে | বাংলা/English toggle, বাংলা সংখ্যা ও তারিখ |
| R5 | UX | খারাপ ছবির আগাম সতর্কতা নেই | Photo check (শুধু পরামর্শ; ছবি বদলায় না, threshold test set থেকে নেওয়া নয়) |
| R6 | UX | Extension officer-কে দেখানোর মতো রিপোর্ট নেই | Print / PDF রিপোর্ট |
| R7 | UX | Flag-এর ব্যাখ্যা শুধু hover-এ (mobile-এ দেখা যেত না) | ব্যাখ্যা সরাসরি লেখা |
| R8 | UX | Test-model সতর্কতা দুবার দেখাত | একবার, শীর্ষে |
| R9 | Quality | Frontend-এ কোনো test ছিল না; CI ছিল না | ১৪টি frontend test + GitHub Actions |

### Thesis-এর দিক থেকে নোট
- বাংলা লেখা ইংরেজি লেখার অনুবাদ মাত্র; class-এর সংজ্ঞা বা দাবি বদলানো হয়নি। Pathologist-এর লিখিত উত্তর এলে দুটো ফাইল একসাথে হালনাগাদ করতে হবে।
- Photo check-এর threshold (ছোট দিক < ৪০০ px, গড় উজ্জ্বলতা < ৪৫, ৩৫%-এর বেশি প্রায়-সাদা pixel) UI-এর সাধারণ অনুমান; field test set দেখে ঠিক করা হয়নি, এবং thesis-এ এগুলো ব্যবহার করা যাবে না।
- Scan delete করলে সেই ছবির SHA-256 রেকর্ডও মুছে যায় — app-এর ছবি কখনো research dataset-এ না যাওয়ায় এতে thesis-এর কোনো প্রমাণ হারায় না।

### যাচাই (v7)
| যাচাই | ফল |
|---|---|
| Frontend test (অনুবাদ সম্পূর্ণতা, thesis content, flags, CSV) | ১৪/১৪ |
| Backend test (scan delete সহ) | ২৮/২৮ |
| Inference service test | ২৭/২৭ |
| Web + admin production build | সফল |
| Headless Chrome: বাংলা/ইংরেজি, desktop/mobile, photo check (অন্ধকার ছোট ছবি দিয়ে), print preview | Layout ঠিক, কোনো runtime error নেই |

এখনো বাকি: Firebase emulator rules test, live deploy-এ end-to-end scan ও delete, Kaggle export script-এর প্রথম run, admin panel-এর বাংলা সংস্করণ।

---

## ৯. তৃতীয় আপডেট (v7 → v8): occlusion map

| বিষয় | বিবরণ |
|---|---|
| কী যোগ হলো | Inference service-এ `/explain`, Worker-এ `/api/scans/:id/explain`, UI-তে overlay |
| কেন occlusion, Grad-CAM নয় | ONNX bundle-এ gradient নেই; occlusion মডেল-নিরপেক্ষ, তিনটি backbone-এর সম্মিলিত (fused) ফলের উপর সরাসরি কাজ করে |
| সঠিকতার যাচাই | ম্যাপের প্রতিটি ঘর letterbox padding বাদ দিয়ে মূল ছবির সঠিক অংশে বসে (test: ঘরগুলো মিলে পুরো ছবি ঢাকে); preprocessing refactor-এর পর tensor v7-এর সাথে হুবহু এক (test) |
| Protocol-এর সাথে সম্পর্ক | §9.3 অনুযায়ী heatmap শুধু সহায়ক, প্রমাণ নয় — UI-তে এই সতর্কতা লেখা আছে। App-এর ম্যাপ thesis-এর Grad-CAM বা §9.2-এর matched occlusion test-এর বিকল্প নয়, কারণ সেখানে expert-marked lesion mask ও matched non-lesion control লাগে |
| সীমাবদ্ধতা | ৭×৭ মোটা দাগ; patch-এর রং (normalization mean) নিজেই একটি পছন্দ; অনেক ছোট পরিবর্তন (< ০.৫ percentage point) ইচ্ছাকৃতভাবে দেখানো হয় না (display rule) |
| যাচাই | Inference ৩৪/৩৪, backend ৩১/৩১, frontend ১৪/১৪ test; build সফল; dummy model-এর আসল `/explain` output দিয়ে বাংলা ও ইংরেজি overlay screenshot |

