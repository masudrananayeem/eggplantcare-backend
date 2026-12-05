# EggplantCare AI: final setup (tomar laptop = model server)

Ei guide e **shudhu copy-paste** korlei hobe. Sob command **PowerShell** e chalabe.
Kono `<...>` placeholder nai. Ja lekha ache, thik tai copy koro.

---

## Keno age cholto, ar ekhon cholchilo na

1. `eggplantcare-frontend\.env` e `VITE_API_BASE_URL=http://localhost:8787cd` lekha chilo. Shesh e bhul kore `cd` dhuke gechilo, tai web API (Worker) khuje pacchilo na.
2. `inference-service\bundle\` folder e **real model chilo na**, shudhu README chilo.

`laptop.py` ei dhoroner bhul nije dhore ar thik kore. Nicher dhap gula follow koro.

---

## 0. Ei version ta boshao (ekbar)

1. Zip ta extract koro.
2. Extract kora `Eggplantcare-AI` folder er **bhitorer sob kichu** select kore copy koro. Tarpor `D:\Web Development\Eggplantcare-AI` e paste koro. Windows jiggesh korle **"Replace the files in the destination"** dao.
   Tomar `.env`, `.dev.vars`, `node_modules`, `.venv` ar `.git` jemon ache temon thakbe, karon zip e egula nai.
3. Google Drive e **My Drive → BI-EDE_Research → `app_bundle_T3_seed42.zip`** e right-click kore **Download** dao. File ta **Downloads** folder e thakbe. Virus scan warning ashle "Download anyway" dao.
4. Purono PowerShell window gula bondho koro, jemon `uvicorn`, `npm run dev` ba `pnpm dev:web` cholche emon window.

---

## 1. Local e chalao (shudhu ei laptop e)

```powershell
cd "D:\Web Development\Eggplantcare-AI\eggplantcare-backend"
python laptop.py local
```

- Prothombar Downloads er zip theke model boshabe. Kichu bhul config thakle seta thik korbe, `[!!]` line e ki thik korlo seta dekhabe.
- `READY` dekhale browser e web khule jabe:
  - Web: http://localhost:5173
  - Admin: http://localhost:5174
- Model, API, web ar admin, ei 4 tai **ei ekta window** e chole. **Ctrl+C** dile shob ekshathe bondho hoy.
- Shudhu check korte chaile, kichu na chaliye: `python laptop.py check`

---

## 2. Deploy (Cloudflare), ekbar korlei hobe

### 2.1 cloudflared install (ekbar)

```powershell
winget install --id Cloudflare.cloudflared -e
```

Install hoye gele PowerShell **bondho kore notun ekta khulo**.

### 2.2 Web + admin + API publish

```powershell
cd "D:\Web Development\Eggplantcare-AI\eggplantcare-backend"
python laptop.py deploy
```

- Browser e Cloudflare login page khulle **Allow** chapo.
- Script nije ei kaj gula kore:
  - Pages project banay
  - API (Worker) deploy kore
  - Firebase secret boshay (tomar `.dev.vars` theke)
  - web ar admin build kore upload kore
- Shesh e `DEPLOYED` er niche **Web, Admin ar API** er URL dekhabe.

### 2.3 Firebase e domain allow koro (haate, 1 minute, ekbar)

1. https://console.firebase.google.com e jao. Project **AgroPlant** → **Authentication** → **Settings** → **Authorized domains** → **Add domain**.
2. Deploy er shesh e je **duita domain** dekhabe, egula ekta ekta kore add koro. `https://` chhara likhbe, jemon `eggplantcare-web.pages.dev` ar `eggplantcare-admin.pages.dev`. Tomar ta te sheshe kichu extra letter thakte pare, tai screen e ja dekhay thik tai likho.

### 2.4 Live site e laptop er model chalu koro

```powershell
cd "D:\Web Development\Eggplantcare-AI\eggplantcare-backend"
python laptop.py online
```

- `READY` dekhale live web e **Model connected** dekhabe. Ei window ta **khola rakho**.
- Local ar live dutoi eksathe chai? Tahole `python laptop.py local --online`.
- Protibar chalu korle notun tunnel URL toiri hoy. Script nije oita live API te boshiye dey, tomake kichu korte hobe na.
- Laptop bondho ba sleep e gele live site e **model offline** dekhabe. Eta normal. Abar `python laptop.py online` chalalei hobe.

---

## 3. Defense er din (checklist)

- [ ] Laptop charge e rakho, internet connected rakho. **Sleep off** koro: Settings → System → Power → Screen and sleep → plugged in e **Never**.
- [ ] 10 minute age chalao: `python laptop.py local --online`
- [ ] Live web e ekta leaf scan kore dekho. Admin → **Models** → **Test** dile shob green ashbe.
- [ ] Purono dummy test scan gula History theke delete koro.
- [ ] Bangla ar mobile view ekbar dekho.

---

## 4. GitHub e push (code change gula)

```powershell
cd "D:\Web Development\Eggplantcare-AI\eggplantcare-backend"
git add -A
git commit -m "Laptop server: laptop.py (local, deploy, online) and Cloudflare config"
git push

cd "D:\Web Development\Eggplantcare-AI\eggplantcare-frontend"
git add -A
git commit -m "Docs: laptop server guide"
git push
```

`.env`, `.dev.vars`, model bundle ar `.laptop\` folder `.gitignore` e ache, tai egula push hobe na.

---

## 5. Somossa hole

Prothome eta chalao: `python laptop.py check`. Eta ki thik ache ar ki thik nai seta bole dibe.

| Ja dekhacche | Ki korbe |
|---|---|
| `Real model nai` | Drive theke `app_bundle_T3_seed42.zip` Downloads e namao. Onno folder e rakhle: `python laptop.py bundle "D:\full\path\app_bundle_T3_seed42.zip"` |
| `Port 7860 e purono DUMMY model server chalche` | Purono uvicorn window bondho koro, tarpor abar chalao |
| `Port 8787 e purono API chalche` | Purono `npm run dev` window bondho koro |
| `cloudflared nai` | Dhap 2.1 koro, tarpor **notun** PowerShell khulo |
| `workers.dev subdomain nai` | https://dash.cloudflare.com → **Workers & Pages** ekbar khulo, tarpor abar `python laptop.py deploy` |
| Live web e login hoy na (`unauthorized-domain`) | Dhap 2.3 koro |
| Live web e CORS error | Abar `python laptop.py deploy` chalao |
| Live web e "model offline" | Laptop e `python laptop.py online` chalu ache kina dekho |
| `Model bundle thik nai: SHA-256 mismatch` | Zip ta abar download koro (bhanga file), tarpor `python laptop.py bundle` |
| Admin → Admins e "One-time setup: let the API manage admins" | Dhap 7.1 er IAM role ta dao |
| Notun admin console e dhukte pare na | Oi manush ke sign out kore abar sign in korte bolo |

Protita server er log thake `eggplantcare-backend\.laptop\logs\` folder e.

---

## 6. Thesis er jonno note (§4.4.2)

Deployment ekhon emon:
- Web ar admin cholche **Cloudflare Pages** e.
- API cholche **Cloudflare Worker** e. Login ar database er jonno **Firebase Auth + Firestore**.
- Model server hishebe frozen ONNX bundle `biede-T3-best_challenge-seed42-20261204` cholche researcher er laptop e. Seta **Cloudflare Tunnel** diye API er sathe jukto.

Hugging Face er free Docker Space 2026 e bondho hoye geche (ekhon PRO lage), tai ei setup. Thesis e jodi "not deployed" lekha thake, seta update koro.

---

## 7. Notun feature (v9.3)

1. **Admin → Admins tab:** email likhe notun admin banano ba sorano jay, command line lage na.
2. **Result e "Ei result ki thik chilo?":** user "Thik" ba "Bhul" dite pare, chaile asol class ar note o. Admin Overview e shob feedback er summary dekhay.
3. **Dark mode:** web er upore 🌙/☀️ button. Protita browser nijer pochondo mone rakhe.
4. **Admin Overview → Scans per day:** shesh 14 din er chart. Bar er upor mouse nile shedin er class onujayi bhag dekhay. **Show table** dile pura table.

Ei version deploy korte age copy-paste koro (dhap 0 er moto), tarpor abar chalao:
```powershell
cd "D:\Web Development\Eggplantcare-AI\eggplantcare-backend"
python laptop.py deploy
```

### 7.1 Notun admin add kora (ekbar 1 ta setup)

**Ekbar matro (1 minute):** API ke admin manage korar permission dao.
1. https://console.cloud.google.com/iam-admin/iam e jao. Upore project **AgroPlant (agroplant-d8c06)** select kora ache kina dekho.
2. `eggplantcare-worker@agroplant-d8c06.iam.gserviceaccount.com` er line e **pencil icon (Edit)** chapo.
3. **Add another role** e search koro `Firebase Authentication Admin`, select koro, tarpor **Save** dao.

**Tarpor jokhon icche:**
1. Notun manush web e nijer email diye **Sign up** korbe.
2. Admin console → **Admins** → oi email likhe **Make admin** chapo.
3. Oi manush **sign out kore abar sign in** korbe, tahole admin console khulbe.

Kauke sorate chaile tar pashe **Remove** chapo. Nijeke ba shesh admin ke sorano jay na, jate keu lock out na hoy.
Purono command line upay (`npm run set-admin`) o kaj kore.

### 7.2 Thesis er jonno
User feedback holo **user er nijer kotha**. Eta verified label na, ar thesis er kono result o na. Admin page e o eta lekha ache. Thesis e chaile lekho: "the prototype collects optional user feedback on each prediction for future review", kintu kono accuracy number hishebe use koro na.
