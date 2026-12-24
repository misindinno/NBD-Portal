# Lead intake webhooks (IndiaMART, Meta Lead Ads, custom)

The portal receives leads from IndiaMART Lead Manager, Meta Lead Ads (Facebook and Instagram) and any system that can POST JSON. Incoming leads are queued in a sheet. A background worker then creates each lead through the normal `saveLead` rules: validation, duplicate rules, the first follow-up, FSR notification and data stamps.

Each lead is committed with one atomic Sheets write that also records a receipt keyed by `SOURCE:EXTERNAL_LEAD_ID`. That receipt guarantees that retries, re-deliveries and reprocessing never create a second lead.

The existing Callyzer webhook (bare `/exec` URL and `?webhook=callyzer`) and the ECS route are unchanged.

## How a lead flows

```mermaid
flowchart LR
  S[IndiaMART / Meta / custom sender] -->|POST ?webhook=...&key=...| P[doPost → _leadIntakeWebhook_]
  P -->|authenticate, parse, de-duplicate| Q[(LEAD_INTAKE_INBOX)]
  P -->|request summary| D[(LEAD_INTAKE_DELIVERIES)]
  Q -->|every minute| W[processLeadIntakeQueue_]
  W -->|Meta only, outside locks| G[Graph API /{lead-id}]
  W -->|normalize → classify → map → assign| C[syncAtomicWrite_]
  C -->|new client| L[saveLead → LEAD_MASTER + FOLLOWUPS + custom values]
  C -->|existing client| A[LEAD_ACTIVITY_LOGS 'New Enquiry']
  C --> R[(_SYNC_OPERATIONS receipt)]
```

1. **Receive.** The endpoint checks the source's URL key, parses the payload, splits it into one event per lead, and drops events whose `SOURCE:EXTERNAL_LEAD_ID` is already queued. It appends the new events and flushes before answering. The answer is a JSON receipt with `success`, `code`, `accepted`, `duplicates`, `rejected` and `requestId`.
2. **Process.** A one-minute trigger runs a single worker, guarded by a lease. It claims up to 10 due events at a time under the script lock, then does the slow work with the lock released:
   - fetches Meta leads from the Graph API;
   - normalizes, classifies, maps and assigns each lead;
   - commits each lead with `syncAtomicWrite_`.
3. **Commit.** Inside the atomic write, the lead is compared with existing clients using the portal's duplicate map: primary and every alternate phone number, email (case-insensitive), then exact company name.
   - **New client:** `saveLead` creates the lead.
   - **Existing client:** a `New Enquiry` entry is added to that lead's activity log. Nothing on the existing lead or its follow-up history is changed.
4. **Record.** The event row gets its status, outcome, lead ID, duration and any error.

### Statuses and outcomes

| Status | Meaning |
|---|---|
| `RECEIVED` | Queued, waiting for the worker. |
| `PROCESSING` | Claimed by the worker. Rows stuck for more than 10 minutes are recovered automatically. |
| `RETRY_PENDING` | A temporary failure. Retries back off 1, 2, 4… up to 60 minutes; Meta token problems wait 60 minutes and rate limits wait 15. |
| `SUCCESS` | Finished. See the Outcome column. |
| `DUPLICATE` | The same external lead was already processed. No new record was created. |
| `FAILED` | Needs attention: validation, missing required data, a lead not found at Meta, a permission problem, or the maximum attempts reached. Retry it from **Integrations → Lead queue**. |

| Outcome | Meaning |
|---|---|
| `CREATED` | A new lead was created. |
| `EXISTING_CLIENT` | Added to an existing lead's activity log. |
| `REVIEW` | Held for review, not added to the sales pipeline. This covers recruitment forms and, if configured, unlisted Meta forms. |
| `IGNORED` | The Meta form is set to Ignore. |
| `DISMISSED` | Dismissed by an administrator. |

## Endpoints

The base URL is the portal's web-app URL, `https://script.google.com/macros/s/<deploymentId>/exec`.

| Purpose | URL | Authentication |
|---|---|---|
| IndiaMART | `<base>?webhook=indiamart&key=<IndiaMART key>` | URL key |
| Meta (Facebook and Instagram) | `<base>?webhook=meta` (aliases `facebook`, `instagram`); add `&key=<Meta URL key>` if you generate one | Page allowlist, Graph re-fetch, optional URL key |
| Custom systems | `<base>?webhook=custom-lead&key=<custom key>` | URL key |
| Universal (detects the source) | `<base>?webhook=leads&key=<that source's key>` | The key must belong to the detected source |
| Meta verification (GET) | `<base>?webhook=meta&hub.mode=subscribe&hub.verify_token=…&hub.challenge=…` | Verify token |

- Add `&format=json` to get a JSON response body. Without it the receipt is wrapped in HTML. Both are returned as a direct HTTP 200, avoiding Apps Script's ContentService redirect, which some senders do not follow.
- The keys are shown once, when generated on the source's tab under **Integrations**.

### Sample requests and responses

IndiaMART (documented Push API body):

```http
POST <base>?webhook=indiamart&key=<key>&format=json
Content-Type: application/json

{"CODE":200,"STATUS":"SUCCESS","RESPONSE":{"UNIQUE_QUERY_ID":"621654886","QUERY_TYPE":"B","QUERY_TIME":"2026-12-09 11:30:00","SENDER_NAME":"Sample Customer","SENDER_MOBILE":"+91-9999999999","SENDER_EMAIL":"customer@example.com","SENDER_COMPANY":"Sample Enterprises","SENDER_CITY":"Delhi","SENDER_STATE":"Delhi","SENDER_PINCODE":"110001","SENDER_COUNTRY_ISO":"IN","QUERY_PRODUCT_NAME":"Sofa Fabric","QUERY_MESSAGE":"Required upholstery fabric","QUERY_MCAT_NAME":"Sofa Fabric","SUBJECT":"Product Enquiry"}}
```

```json
{"success":true,"code":"RECEIVED","requestId":"6f1c…","accepted":1,"duplicates":0,"rejected":0}
```

- A repeat delivery returns `{"success":true,"code":"DUPLICATE","accepted":0,"duplicates":1,…}`.
- Rejections return `success:false`, with codes such as `UNAUTHORIZED`, `SOURCE_DISABLED`, `INVALID_JSON`, `UNSUPPORTED_PAYLOAD`, `PAYLOAD_SOURCE_MISMATCH`, `PAYLOAD_TOO_LARGE`, `BATCH_LIMIT`, `RATE_LIMITED` (30 authentication failures a minute), `BUSY` and `INBOX_FULL`.

IndiaMART wrappers accepted (configurable): the documented `{CODE, STATUS, RESPONSE:{…}}`, a `RESPONSE` array, `{body:{CODE, STATUS, RESPONSE}}`, a bare `RESPONSE` record, and a JSON array of any of these (up to 1,000 records). Enquiry types are mapped as `W` Direct Enquiry, `B` Buy Lead, `P` PNS Call, `BIZ` Catalog View and `WA` WhatsApp Enquiry.

Meta notification (Meta sends this; the worker fetches the details):

```json
{"object":"page","entry":[{"id":"<PAGE_ID>","time":1796796000,"changes":[{"field":"leadgen","value":{"leadgen_id":"<LEAD_ID>","page_id":"<PAGE_ID>","form_id":"<FORM_ID>","ad_id":"<AD_ID>","adgroup_id":"<ADGROUP_ID>","created_time":1796796000}}]}]}
```

Custom system:

```json
{"leads":[{"id":"WEB-1001","name":"Sample Customer","company":"Sample Enterprises","phone":"+91 99999 99999","email":"customer@example.com","city":"Delhi","product":"Sofa Fabric","message":"Required upholstery fabric","customFields":{"budget":"50000"}}]}
```

- One object, an array, or `{"leads":[…]}`.
- Without an `id` (or `externalLeadId`), a hash of the record is used, so an exact re-delivery is still de-duplicated.

## Normalized lead and mapping

Every source is normalized to:

```text
externalLeadId, source, platform, leadType, leadCreatedAt, receivedAt, clientName, companyName,
mobile, alternateMobile, email, alternateEmail, address, city, state, pincode, country,
productName, requirement, subject, campaignId, campaignName, adSetId, adSetName, adId, adName,
formId, formName, pageId, customFields{}, status
```

**Meta fields.** `field_data` is read dynamically:

- Standard questions map to the matching normalized fields: `full_name`, `first_name`/`last_name`, `phone_number`, `email`, `city`, `state`, `zip_code`, `street_address`, `company_name`, and so on.
- Every other question is kept under `customFields`, with multiple-choice answers joined.

New questions in an Instant Form therefore need no code change.

**Platform.** It comes only from Meta's lead `platform` value (`fb` or `ig`). When Meta does not report it, the lead uses the general Meta source label.

**Mapping.** It is configured per source, with optional per-form overrides for Meta. Each mapping takes an incoming field and writes it to a portal field:

- **Incoming field:** a normalized key, `custom.<question>`, or `raw.<path>` into the original record.
- **Portal field:** a writable LEAD_MASTER column or a lead custom field.

Each mapping is applied as replace, append or only-if-empty. Defaults fill empty fields. Required fields can be `contact` (mobile or email) or any normalized key.

**Unmapped data.** Everything not mapped is appended to one configurable field, by default `Client Description`. It goes under an `Enquiry details (<source>)` block that ends with `Reference: SOURCE:EXTERNAL_ID`.

**Protected columns.** Mappings can never write system columns: Lead ID, Stage ID, Assigned To, Lead Status, archive and NBD columns, and timestamps.

**Phones and text.**

- Indian numbers are stored as 10 national digits, the form `leadPhoneKey_` matches; other countries are stored as `+<digits>`.
- IndiaMART `<br>` tags become line breaks.
- Unicode is preserved.

**Company name fallback.** When no company is sent, the contact name is used. Company-name matching is skipped for these fallback names. If such a name collides with an unrelated client, a short phone suffix keeps the new lead distinct.

**Stage and assignment.**

- **Stage:** the configured stage, or the portal's initial stage.
- **Assignment:** rules are checked first (form ID, form name, lead type, platform, Page, campaign, city, state, product), then the source or form mode:
  - the integration user;
  - one fixed user;
  - round robin.

**Recruitment.** Meta forms can be marked Sales, Recruitment (review), Hold for review or Ignore. Unlisted forms whose name contains a recruitment word (job, career, hiring, vacancy, resume…) go to the review queue. Administrators can then **Create lead** or **Dismiss**.

## Data storage

There are no new LEAD_MASTER columns. These sheets are created when a source is first enabled, in the portal workbook:

| Sheet | Contents |
|---|---|
| `LEAD_INTAKE_INBOX` | One row per lead event: IDs, idempotency key, status, outcome, attempts, deliveries, timings, lead ID, errors, Graph HTTP status, the received payload and the prepared lead (JSON). |
| `LEAD_INTAKE_DELIVERIES` | One row per HTTP request, kept to the last 500. Holds the result code and counts, never the payload. |
| `LEAD_INTAKE_AUDIT` | Configuration changes, credential updates (never values), reveals, imports and reprocessing. Kept to the last 2,000. |
| `_SYNC_OPERATIONS` | Created if missing; already used by two-way sync. Commit receipts are the permanent duplicate registry. Creating it does not turn on browser two-way sync. |

**Retention.** Completed and dismissed queue rows are deleted after the retention period (default 90 days). Failed rows are kept twice as long. Pending work is never deleted. Duplicate protection does not depend on queue rows.

**Lead Source values.** Enabling a source adds its Lead Source values (for example IndiaMART, Facebook Lead Ads, Instagram Lead Ads) to the CONFIG dropdown.

## Configuration

The **Integrations** page (sidebar; needs configuration rights) has one tab per integration:

| Tab | What it does |
|---|---|
| Overview | What needs attention (failed or held leads, a missing integration user, Meta token problems), a card per integration with its status and counts, and the shared lead intake settings: integration user (an Admin or Manager who creates the leads), retention and maximum attempts. |
| IndiaMART, Meta Lead Ads, Website & custom | Each source has the same sections:<br>1. **Connect:** numbered setup steps with the URL, keys and tokens.<br>2. **New leads:** lead source value, stage and assignment.<br>3. **Lead forms** (Meta only): what each form is for, recruitment words, unlisted forms, name lookups, and the optional 6-hourly re-check.<br>4. **Lead fields:** required fields, where unmapped details go, company fallback, and a collapsible mapping and defaults editor.<br>5. **Test:** a dry run or import using a sample for that source.<br>6. **Recent leads.**<br>Meta's Connect step also holds the Page IDs, verify token, connection test, missed-lead check and optional security settings. |
| Callyzer calls | The existing Callyzer call webhook: URL, enable, employee tags and recent deliveries. |
| Lead queue | Every lead event. Filter by status, source, outcome or ID; inspect masked payloads (revealing personal data is audited); retry, create from review, dismiss, retry all failed, and process the queue now. |
| Logs | Recent requests (including rejected ones), a webhook URL checker and configuration changes. |

**Saving.** Edits to lead source settings are kept as a draft across tabs. A save bar appears until you save or discard them.

**Background syncs.** They refresh only the open tab, only when its data changed, and wait while you are typing or have unsaved edits.

### Script Properties

All are set from the UI. Do not edit them by hand unless you are rolling back.

| Property | Purpose |
|---|---|
| `LEAD_INTAKE_CONFIG_PARTS`, `LEAD_INTAKE_CONFIG_0…n` | Non-secret configuration, stored as chunked JSON. |
| `LEAD_INTAKE_INDIAMART_KEY` | IndiaMART URL key, generated. |
| `LEAD_INTAKE_CUSTOM_KEY` | Custom webhook URL key, generated. |
| `LEAD_INTAKE_META_VERIFY_TOKEN` | Meta webhook verify token, generated. |
| `LEAD_INTAKE_META_PAGE_TOKEN` | Long-lived Meta Page access token, pasted. |
| `LEAD_INTAKE_META_APP_SECRET` | Optional. Sends `appsecret_proof` with Graph calls. |
| `LEAD_INTAKE_META_URL_KEY` | Optional key that Meta callback URLs must carry. |
| `LEAD_INTAKE_WORKER_LEASE`, `LEAD_INTAKE_WORKER_LAST`, `LEAD_INTAKE_CLEANUP_AT`, `LEAD_INTAKE_META_BACKFILL_AT`, `LEAD_INTAKE_META_HEALTH`, `LEAD_INTAKE_META_SEEN_FORMS`, `LEAD_INTAKE_RR_*` | Worker state, health and round-robin position. |

## IndiaMART setup

1. In the portal, open **Integrations**. On **Overview**, choose the integration user. On the **IndiaMART** tab, tick **Receive IndiaMART leads**, then save.
2. Click **Generate** next to URL key and copy the full webhook URL. It is shown once.
3. In IndiaMART **Lead Manager → Settings → Push API / CRM integration**, choose **Other**, paste the URL as the Webhook Listener URL, and confirm the OTP sent to the primary mobile.
4. Send IndiaMART's test lead. It appears in **Queue & logs**; **Process queue now** creates it immediately.

IndiaMART treats any HTTP 200 as delivered and keeps retrying non-200 responses. It deactivates the push after 48 hours of failures. See the security limitations below for what this means with Apps Script.

## Meta Lead Ads setup

1. In Meta for Developers, create or choose an app owned by the business that owns the Page. Add the **Webhooks** product.
2. Obtain a long-lived Page access token from a person who can advertise on the Page and its ad account. It needs `leads_retrieval`, `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata` and `ads_management`. Advanced access through App Review is needed if the Page belongs to another business.
3. In the portal, open **Integrations → Meta Lead Ads**:
   1. Enter the Facebook Page IDs and save with Meta enabled.
   2. Paste the Page token (and optionally the app secret).
   3. Generate a verify token.
   4. Optionally generate a URL key.
4. In the Meta app, go to **Webhooks → Page** and subscribe with the callback URL and verify token from step 3, then subscribe to the `leadgen` field.
5. Subscribe the app to each Page, either with `POST /{page-id}/subscribed_apps?subscribed_fields=leadgen` using the Page token or from the app dashboard.
6. Click **Test Meta connection**. It checks the token, each Page, and whether an app receives `leadgen` events.
7. Create a test lead with Meta's Lead Ads Testing Tool and confirm it in **Queue & logs**.
8. **Preview last 24 h** counts submissions without writing to the queue. **Check for missed leads (24 h)** also queues new entries. Both read the current Instant Forms on the configured Pages, skip forms marked Ignore and apply the selected time window. This includes forms that have never sent a webhook. The optional **Re-check recent leads every 6 h** uses the same lookup with the configured number of hours.

The Graph API version defaults to `v27.0`, the latest version in Meta's changelog at the time of writing. Update it in settings when Meta releases a new version.

## Security model and limitations

These limitations are real. Read them before going live.

**Meta signatures cannot be checked.**
- Apps Script web apps cannot read request headers, so `X-Hub-Signature-256` is not verified. This is not claimed anywhere in the portal.
- These controls are in place instead:
  - Notifications only name lead IDs; every lead's data is re-read from the Graph API with your Page token. A forged notification cannot create a fake lead: an unknown ID fails with `META_NOT_FOUND`.
  - Pages outside the allowlist are rejected.
  - An optional URL key can be required.
  - Authentication failures are rate-limited.
- To verify signatures, place a small HTTPS gateway (Cloudflare Worker, Cloud Run, etc.) in front of the webhook. It would check the signature against the raw body, answer Meta's verification itself, and forward to the Meta URL above. This was considered and not chosen.

**Senders always see HTTP 200.**
- Apps Script cannot return error status codes, so a request that fails *before* the event is recorded is not retried by IndiaMART or Meta. Examples are the script lock being busy for 15 s or the queue being full.
- Such requests are logged in **Requests & audit**.
- For Meta, the 6-hourly re-check and **Check for missed Meta leads** recover them.
- For IndiaMART there is no automatic recovery yet. Pulling leads through IndiaMART's CRM Pull API would be a follow-up.

**Meta verification uses a redirect.**
- The verification response uses ContentService, which Google serves through a one-time `script.googleusercontent.com` redirect.
- If Meta does not follow it, **Verify and save** fails in the Meta dashboard. A gateway is then required.

**URL keys are bearer secrets.** They are compared in constant time and can be rotated by generating a new key, but anyone holding a URL can post to that source. Rotate the key if a URL leaks.

**Credential handling.**
- Credentials live only in Script Properties.
- The UI shows only whether each is set (and the last four characters of generated keys).
- Graph tokens are sent as query parameters, as Meta documents, and URLs are never logged.

**Personal data.**
- Queue rows hold lead personal data in the portal workbook, which is administrator-owned.
- The admin inspector masks names, phones, emails and addresses unless an administrator reveals them, and every reveal is audited.
- Retention removes old rows.
- Request logs never contain payloads.

**Formula injection.** Values are written as literal text by the atomic commit. Queue writes neutralise formula-leading text.

## Tests

- `tests/lead-intake.test.js` has 19 tests. They run the real `saveLead`, the sync transaction and the duplicate rules through `tests/helpers/lead-intake-fixture.js`.
- Covered scenarios:
  - **Successful leads:** IndiaMART and Meta lead creation; multiple events in one request.
  - **Duplicates:** duplicate and simultaneous duplicate deliveries; re-delivery after queue cleanup; an existing customer with a new enquiry.
  - **Payload handling:** missing optional fields, invalid JSON, unsupported or mismatched payloads, invalid authentication, disabled sources, custom Meta questions, recruitment routing.
  - **Graph API failures:** expired Meta token and rate limiting, both with backoff and recovery.
  - **Commit failures:** spreadsheet write failures, and a commit that landed before an error was reported.
  - **Recovery:** interrupted processing and the maximum-attempts limit.
  - **Admin tools:** dry run, admin import, masking, Meta verification, configuration validation.
  - **Permissions and compatibility:** endpoint permission contracts; Callyzer and ECS backward compatibility.
- Run everything with:

```powershell
node scripts/check-syntax.js
node --test tests/*.test.js
```

## Deployment

1. Merge to `dev` and let **Dev checks** pass. Pushing to `master` runs `clasp push` to every portal's Apps Script project (head code only), so test on the portal's test deployment first.
2. Deploy one portal with `.\deploy.ps1 -Client <client>`. This runs the preflight, push, versioned deploy and smoke check.
3. In that portal, configure each source on **Integrations**. Saving with a source enabled creates the sheets and the one-minute trigger (`processLeadIntakeQueue_`), installed as the deploying user.
4. Dry-run each sample, then send one real test lead per source before announcing the URLs.

No new OAuth scopes are needed. The required scopes (`script.external_request`, `spreadsheets`, `script.scriptapp`) and the Sheets advanced service are already enabled.

## Rollback

| Goal | What to do |
|---|---|
| Stop intake immediately | Untick the source and save. Its endpoint then answers `SOURCE_DISABLED`; queued events are still processed. |
| Stop processing | Delete the `processLeadIntakeQueue_` trigger in Apps Script → Triggers. Events stay queued until it is reinstalled by saving the settings. |
| Remove the code | Redeploy the previous version (Apps Script → Deploy → Manage deployments → edit → previous version), or revert the commit and run `.\deploy.ps1 -Client <client>`. The bare/Callyzer and ECS routes do not depend on the new files. |
| Clean up data (optional) | Delete the `LEAD_INTAKE_*` sheets and `LEAD_INTAKE_*` Script Properties. Leads already created stay as normal leads. Keep `_SYNC_OPERATIONS`: it is shared with two-way sync and protects against duplicates if intake is re-enabled. |
