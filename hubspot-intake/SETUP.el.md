# Στήσιμο για το demo (Paul)

Στόχος: να τρέχει όλο το σύστημα σε δικό σου n8n (Hostinger) και Supabase Free, με δικό σου HubSpot
test account, Gmail, Slack και τον test αριθμό WhatsApp της Meta, για να γράψεις το Loom.
Χρόνος: περίπου 1,5–2 ώρες την πρώτη φορά.

Θα χρειαστείς:
- Το repo στο PC σου, στο branch `claude/hubspot-intake-demo`.
- Node 20 ή νεότερο.

Τα αρχεία που ανεβαίνουν είναι ήδη έτοιμα:
- `hubspot-intake/n8n/workflows/*.json`
- `hubspot-intake/whatsapp/dashboard.ts`

```powershell
git fetch origin claude/hubspot-intake-demo
```
```powershell
git checkout claude/hubspot-intake-demo
```

---

## 1. Supabase (βάση)

1. Νέο project στο Supabase (Free, region Sydney ή Frankfurt). Κράτα το database password.
2. **SQL Editor → New query**: επικόλλησε όλο το `hubspot-intake/migrations/001_schema.sql` και πάτα **Run**.
3. Νέο query: επικόλλησε όλο το `hubspot-intake/migrations/002_functions.sql` και πάτα **Run**.
4. Νέο query, για να ενεργοποιήσεις τον χρήστη του n8n. Βάλε δικό σου δυνατό κωδικό:
   ```sql
   alter role n8n_app with login password 'ΒΑΛΕ-ΕΝΑΝ-ΔΥΝΑΤΟ-ΚΩΔΙΚΟ';
   ```
5. Πήγαινε στο **Connect** (πάνω) → **Session pooler** και κράτα τα host, port (5432), database (`postgres`)
   και το project ref. Ο χρήστης για το n8n είναι **`n8n_app.<project-ref>`**.
   Παράδειγμα: `n8n_app.abcdxyz`.
6. Ρυθμίσεις της επιχείρησης για το demo, με ένα query στο SQL Editor. Τα στοιχεία είναι ενδεικτικά·
   το `portal_id` το βρίσκεις στο HubSpot, πάνω δεξιά στο μενού του λογαριασμού:
   ```sql
   update intake.settings set config = config
     || '{"business_name":"Acme IT Solutions","business_description":"Acme IT Solutions sells automation and IT support to small clinics and professional offices in Australia. A sales inquiry asks about services, pricing, a quote or a call.","own_domains":["ΤΟ-DOMAIN-ΤΟΥ-GMAIL-ΣΟΥ-ΑΝ-ΕΙΝΑΙ-ΔΙΚΟ"]}'::jsonb;
   ```
   ```sql
   update intake.settings set config = jsonb_set(config, '{hubspot,portal_id}', '"ΤΟ-PORTAL-ID"');
   ```
   Αν το Gmail σου είναι `@gmail.com`, άφησε το `own_domains` κενό (`[]`). Αλλιώς τα δικά σου email
   θα αγνοούνται.

## 2. HubSpot

1. Στο HubSpot test account φτιάξε ένα **Service key** με όνομα «Lead Intake». Τα private apps δεν
   φτιάχνονται πια· το service key είναι ο αντικαταστάτης τους και δουλεύει με τον ίδιο τρόπο.
   Το βρίσκεις στο **Settings → Integrations → Service Keys** ή στο **Development → Create → Service key**.
2. Scopes:
   - `crm.objects.contacts.read`
   - `crm.objects.contacts.write`
   - `crm.objects.deals.read`
   - `crm.objects.deals.write`
   - `crm.schemas.contacts.write`
   - `crm.schemas.deals.write`
3. Create και αντέγραψε το key.
4. Δημιούργησε τα δύο μοναδικά πεδία από το PC σου. Τρέξε τις δύο εντολές μία μία, στον φάκελο του repo:
   ```powershell
   $env:HUBSPOT_TOKEN="pat-ΤΟ-TOKEN"
   ```
   ```powershell
   node hubspot-intake/scripts/hubspot-setup.mjs
   ```
   Πρέπει να δεις `contacts.intake_contact_id: created` και `deals.intake_inquiry_id: created`.
   Αν βγει 403, λείπει scope.

## 3. Slack

1. Στο https://api.slack.com/apps: **Create New App → From scratch** («Lead Intake»), στο workspace σου.
2. **OAuth & Permissions → Bot Token Scopes**: `chat:write`. Μετά **Install to Workspace** και αντέγραψε
   το **Bot User OAuth Token** (`xoxb-...`).
3. Φτιάξε τα κανάλια `#sales-leads` και `#automation-alerts`. Σε καθένα γράψε `/invite @Lead Intake`.

## 4. Gmail

Το inbox πρέπει να είναι **Gmail ή Google Workspace**. Ένα email σε άλλον πάροχο (π.χ. Hostinger), που απλώς
το διαβάζεις από την εφαρμογή Gmail μέσω IMAP, **δεν** δουλεύει με το Gmail API. Για το demo, φτιάξε
ένα νέο δωρεάν `@gmail.com` και βάλε `"own_domains":[]`.

1. Στο Gmail που θα δείξεις, φτιάξε ετικέτα (label) με όνομα ακριβώς `intake-captured`.
2. Στο n8n: credential **Gmail OAuth2**. Αν δεν έχεις ήδη Google OAuth client για το n8n σου, ακολούθησε
   τον οδηγό του n8n (Google Cloud → OAuth client → redirect URL από το n8n).

## 5. n8n

### Credentials
Φτιάξε τα παρακάτω credentials με **ακριβώς** αυτά τα ονόματα, ώστε να τα βρουν μόνα τους τα workflows:

| Όνομα | Τύπος | Τι βάζεις |
|---|---|---|
| `Intake Postgres` | Postgres | Host και database του session pooler, Port **5432** (όχι 6543), User `n8n_app.<project-ref>` (project ref = Project Settings → General → Project ID), ο κωδικός του βήματος 1.4 (όχι ο database password), SSL **Require**, **Ignore SSL issues: on** (αλλιώς «self-signed certificate»), SSH Tunnel off |
| `Intake HubSpot` | HubSpot App Token | Το service key |
| `Intake OpenAI` | OpenAI | Το API key σου |
| `Intake Gmail` | Gmail OAuth2 | Σύνδεση με το Gmail του demo |
| `Intake Slack` | Slack API | Το `xoxb-...` |
| `Intake website secret` | Header Auth | Name: `X-Intake-Secret`, Value: ένα τυχαίο μακρύ string. **Κράτα το** |

### Import
1. **Workflows → Import from File**: εισάγεις με τη σειρά τα `0-errors.json`, `1-capture-email.json`,
   `2-website-form.json`, `2b-demo-form.json`, `3-process.json`, `4-deliver.json` και `5-monitor.json`.
2. Σε κάθε workflow άνοιξε όσα nodes δείχνουν κόκκινο credential και διάλεξε το αντίστοιχο από τη λίστα.
   Συνήθως τα βρίσκει μόνο του από το όνομα.
3. Στα workflows 1 έως 5: **Settings → Error workflow → «Intake · 0 Errors»** και Save.
4. Ενεργοποίησε (**Active**) όλα τα workflows. Ξεκίνα από το 0 και τελείωσε με το 5.
5. Στο «Intake · 2 Website form», άνοιξε το Webhook node και αντέγραψε το **Production URL**. Αυτό είναι
   το `WEBSITE_URL`.
6. Στο «Intake · 2b Demo form», άνοιξε το node «Demo contact form» και αντέγραψε το **Production URL**.
   Αυτή είναι μια σελίδα φόρμας του n8n (Full name, Email, Mobile, Company, Current lead volume and
   bottlenecks), την ανοίγεις στον browser και τη συμπληρώνεις στο Loom. Δεν έχει κωδικό: απενεργοποίησέ
   την μετά το demo.

### Πρώτος έλεγχος
Στο SQL Editor της Supabase:
```sql
select intake.health_report();
```
Αν όλα είναι 0 και δεν βλέπεις σφάλματα στα Executions του n8n μέσα σε 2–3 λεπτά, η σύνδεση είναι σωστή.

## 6. WhatsApp (test αριθμός της Meta)

1. Στο https://developers.facebook.com: **Create App → Business** και πρόσθεσε το προϊόν **WhatsApp**.
   Στο **API Setup** υπάρχει ο test αριθμός. Κράτα το **Phone number ID**. Στο «To», πρόσθεσε και επιβεβαίωσε
   το κινητό σου.
2. **App settings → Basic → App secret**: αντέγραψε το.
3. Supabase → **Edge Functions → Deploy a new function → Via Editor**. Όνομα: `intake-whatsapp`.
   Επικόλλησε όλο το `hubspot-intake/whatsapp/dashboard.ts`. Πριν το deploy, απενεργοποίησε το
   **Verify JWT** (το webhook της Meta δεν έχει JWT· την ασφάλεια την κάνει ο έλεγχος υπογραφής).
4. Supabase → **Edge Functions → Secrets**, πρόσθεσε τα:
   - `META_APP_SECRET` = το App secret
   - `META_VERIFY_TOKEN` = ένα τυχαίο string της επιλογής σου
   - `WHATSAPP_PHONE_NUMBER_ID` = το Phone number ID
5. Στη Meta: **WhatsApp → Configuration → Webhook → Edit**:
   - Callback URL: `https://<project-ref>.supabase.co/functions/v1/intake-whatsapp`
   - Verify token: το ίδιο με το `META_VERIFY_TOKEN`
   - **Verify and save**, και μετά **Manage → messages → Subscribe**.
6. Δοκιμή: στείλε από το κινητό σου ένα «hi» στον test αριθμό. Μετά από περίπου 1–2 λεπτά (60" σιωπής για
   το burst), δες στα Executions του n8n το «Intake · 3 Process».

## 7. Demo (σενάρια για το Loom)

Το script στέλνει ό,τι θα έστελνε η φόρμα του site και η Meta, με υπογραφή όπως η Meta. Ορίζεις μία φορά
ανά παράθυρο PowerShell τις παρακάτω τιμές, μία εντολή τη φορά:

```powershell
$env:WEBSITE_URL="https://ΤΟ-N8N-ΣΟΥ/webhook/intake-website"
```
```powershell
$env:WEBSITE_SECRET="ΤΟ-SECRET-ΤΟΥ-HEADER-AUTH"
```
```powershell
$env:WHATSAPP_URL="https://<project-ref>.supabase.co/functions/v1/intake-whatsapp"
```
```powershell
$env:META_APP_SECRET="ΤΟ-APP-SECRET"
```
```powershell
$env:WA_PHONE_NUMBER_ID="ΤΟ-PHONE-NUMBER-ID"
```

Για να δεις τη λίστα με τα σενάρια:
```powershell
node hubspot-intake/scripts/demo.mjs
```
Για να τρέξεις ένα σενάριο (εδώ το 1):
```powershell
node hubspot-intake/scripts/demo.mjs 1
```

| # | Τι δείχνει | Τι περιμένεις (σε 1–2 λεπτά) |
|---|---|---|
| 1 | Νέο lead από το site, υψηλή προτεραιότητα | Επαφή Sarah Mitchell, deal, μήνυμα στο `#sales-leads`, draft στο Gmail |
| 2 | Η ίδια στο WhatsApp χωρίς email | **Ίδια** επαφή, note στο ίδιο deal, κανένα νέο deal (περιμένει 60" σιωπής) |
| 3 | Διπλό κλικ στη φόρμα | Ένα μόνο lead (James Carter) |
| 4 | Spam / SEO | Τίποτα στο HubSpot· `status = 'ignored'` στο `intake.raw_events` |
| 5 | Πελάτης με πρόβλημα υποστήριξης | Επαφή + deal κατηγορίας service, **χωρίς** Slack, με draft |
| 6 | Email από άλλη διεύθυνση, κινητό στην υπογραφή | Το script τυπώνει τι να στείλεις με το χέρι· ταιριάζει με τη Sarah από το κινητό |

Τα σενάρια 1 και 2 πρέπει να τρέξουν με αυτή τη σειρά. Το 6 δουλεύει μόνο μετά το 1.

**Σενάριο 1 από τη φόρμα του n8n (πιο ωραίο στο βίντεο):** αντί για `demo.mjs 1`, άνοιξε τη Demo form και γράψε
Sarah Mitchell, `sarah@brightdental.example`, `0491 570 156`, Bright Dental, και στο τελευταίο πεδίο π.χ.
«4 dental clinics in Brisbane, about 40 enquiries a week, we lose many after hours. Budget approved,
want to start this month.» Το σενάριο 2 (`demo.mjs 2`) θα την ενώσει κανονικά από το κινητό.

**Ξανά από την αρχή (πριν από νέα λήψη):**
- Σβήσε στο HubSpot τις επαφές και τα deals του demo.
- Στη Supabase, τρέξε στο SQL Editor (σβήνει **μόνο** δεδομένα του intake, όχι ρυθμίσεις):
  ```sql
  truncate intake.outbox, intake.review_queue, intake.inquiry_events, intake.inquiries, intake.contact_identifiers, intake.contacts, intake.raw_events, intake.ops_alerts restart identity cascade;
  ```
- Περίμενε 10 λεπτά πριν ξανατρέξεις το σενάριο 3. Το ίδιο περιεχόμενο μέσα σε 10' θεωρείται διπλό κλικ.

## 8. Αν κάτι δεν δουλεύει

- `select * from intake.open_reviews;` δείχνει τι περιμένει άνθρωπο.
- `select id, channel, status, last_error from intake.raw_events order by id desc limit 20;` δείχνει τα μηνύματα και το σφάλμα του καθενός.
- `select id, kind, status, last_error from intake.outbox order by id desc limit 20;` δείχνει τις αποστολές προς HubSpot, Slack και Gmail.
- Στο Slack `#automation-alerts` έρχονται όλα τα σφάλματα.
