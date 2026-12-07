-- HubSpot Lead Intake: schema.
-- Everything lives in the `intake` schema, which is not exposed through Supabase's REST API.
-- n8n talks to it only through the functions in 002_functions.sql, as role n8n_app
-- (EXECUTE only, no direct table access).
--
-- Responsibilities:
--   Postgres  every guarantee: nothing is lost, nothing happens twice, who is who.
--   n8n       orchestration only (fetch, call functions, call APIs). Keeps no state.
--   AI        reads and extracts. Never decides whether two messages are the same person.

create schema if not exists intake;

-- ---------------------------------------------------------------------------
-- Settings (one row). Non-secret configuration, editable in the Supabase table editor.
-- Secrets (API keys, tokens) live only in n8n credentials.
-- ---------------------------------------------------------------------------

create table intake.settings (
  id            boolean primary key default true check (id),
  dedup_window  interval not null default interval '48 hours', -- same person + same category inside this window = one inquiry
  wa_burst      interval not null default interval '60 seconds', -- wait for this much WhatsApp silence before classifying
  wa_burst_max  interval not null default interval '5 minutes',  -- ...but never longer than this
  heartbeat     jsonb not null default '{"email": "24 hours", "website": "72 hours", "whatsapp": "72 hours"}',
  config        jsonb not null default '{}',
  updated_at    timestamptz not null default now()
);

insert into intake.settings (config) values ($json${
  "business_name": "Acme Services",
  "business_description": "Acme Services is a B2B company. Describe here what you sell, to whom, and what a good sales inquiry looks like.",
  "high_priority_rules": "High priority: a sales inquiry with a clear need and buying signal (budget, timeline, number of seats/locations, a request for a quote or a call). Normal: a sales inquiry without those signals, or any service request. Low: vague or very small requests.",
  "default_region": "AU",
  "classify_model": "gpt-4.1-mini",
  "draft_model": "gpt-4.1",
  "min_confidence": 0.6,
  "own_domains": [],
  "ignore_senders": ["noreply", "no-reply", "donotreply", "do-not-reply", "mailer-daemon", "postmaster", "bounce", "notifications"],
  "hubspot": {
    "portal_id": "",
    "app_host": "app.hubspot.com",
    "contact_id_property": "intake_contact_id",
    "deal_inquiry_property": "intake_inquiry_id",
    "create_deals": true,
    "deal_pipeline": "default",
    "deal_stage": "appointmentscheduled",
    "new_contact_lifecycle_stage": "lead"
  },
  "slack": {
    "lead_channel": "#sales-leads",
    "alert_channel": "#automation-alerts",
    "notify_priorities": ["high"]
  },
  "drafts": {
    "enabled": true,
    "tone": "friendly, concise and professional",
    "signature": "Kind regards,\nThe Acme Services team",
    "from_name": "Acme Services"
  }
}$json$::jsonb);

-- Placeholder values people type into forms. Never used as identifiers.
create table intake.placeholder_values (
  id               bigint generated always as identity primary key,
  kind             text not null check (kind in ('phone', 'email')),
  value_normalized text not null,
  unique (kind, value_normalized)
);

-- ---------------------------------------------------------------------------
-- Raw events: written first, exactly as received. The lead cannot be lost after this.
-- ---------------------------------------------------------------------------

create type intake.raw_status as enum (
  'pending', 'processing', 'processed', 'failed', 'dead', 'needs_review', 'ignored'
);

create table intake.raw_events (
  id                bigint generated always as identity primary key,
  channel           text not null check (channel in ('email', 'website', 'whatsapp')),
  external_id       text not null,               -- Message-ID · form submission id · WhatsApp message id (wamid)
  sender            text,                        -- email address · WhatsApp wa_id · form email (for grouping and heartbeat)
  content_hash      text,                        -- sha256 of the content (website double-submit detection)
  occurred_at       timestamptz not null,
  received_at       timestamptz not null default now(),
  payload           jsonb not null,
  status            intake.raw_status not null default 'pending',
  attempts          int not null default 0,
  next_attempt_at   timestamptz not null default now(),
  locked_until      timestamptz,
  last_error        text,
  classification    jsonb,                       -- what the AI said (kept for audit and review)
  processed_at      timestamptz,
  payload_purged_at timestamptz,
  constraint raw_events_dedup unique (channel, external_id)
);

create index raw_events_claimable on intake.raw_events (next_attempt_at)
  where status in ('pending', 'failed', 'processing');
create index raw_events_sender on intake.raw_events (channel, sender, received_at desc);
create index raw_events_content on intake.raw_events (channel, content_hash, received_at desc)
  where content_hash is not null;

-- ---------------------------------------------------------------------------
-- People and inquiries
-- ---------------------------------------------------------------------------

create table intake.contacts (
  id                 uuid primary key default gen_random_uuid(),
  first_name         text,
  last_name          text,
  full_name          text,
  company            text,
  name_tokens        text[] not null default '{}',  -- normalized (latin, lower case); only for name_mismatch
  hubspot_contact_id text,                         -- not unique: two of our contacts may map to one HubSpot record
  created_at         timestamptz not null default now(),
  last_activity_at   timestamptz not null default now(),
  merged_into        uuid references intake.contacts (id)
);

create index contacts_hubspot on intake.contacts (hubspot_contact_id) where hubspot_contact_id is not null;

-- A person has many identifiers (phones, emails). Each identifier belongs to exactly one person.
create table intake.contact_identifiers (
  id                 bigint generated always as identity primary key,
  contact_id         uuid not null references intake.contacts (id),
  kind               text not null check (kind in ('phone', 'email')),
  value_normalized   text not null,
  value_raw          text,
  origin             text not null,             -- email_from · form · whatsapp · message_text
  first_raw_event_id bigint references intake.raw_events (id),
  created_at         timestamptz not null default now(),
  unique (kind, value_normalized),
  check (
    (kind = 'phone' and value_normalized ~ '^\+[1-9][0-9]{7,14}$')
    or (kind = 'email' and value_normalized = lower(value_normalized) and value_normalized ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')
  )
);

create index contact_identifiers_contact on intake.contact_identifiers (contact_id);

create table intake.inquiries (
  id              bigint generated always as identity primary key,
  contact_id      uuid not null references intake.contacts (id),
  channel         text not null,                -- where it first came from
  category        text not null check (category in ('sales', 'service')),
  priority        text not null check (priority in ('high', 'normal', 'low')),
  subject         text,
  summary         text,
  interest        text,
  message         text,
  context         jsonb not null default '{}',
  first_seen_at   timestamptz not null,
  last_touch_at   timestamptz not null,
  touch_count     int not null default 1,
  is_returning    boolean not null default false,
  hubspot_deal_id text,
  created_at      timestamptz not null default now()
);

create index inquiries_dedup on intake.inquiries (contact_id, category, first_seen_at desc);

-- Which raw events fed which inquiry. Makes re-ingest idempotent.
create table intake.inquiry_events (
  raw_event_id bigint not null references intake.raw_events (id),
  inquiry_id   bigint not null references intake.inquiries (id),
  kind         text not null check (kind in ('created', 'touch')),
  created_at   timestamptz not null default now(),
  primary key (raw_event_id, inquiry_id)
);

create index inquiry_events_inquiry on intake.inquiry_events (inquiry_id);

-- ---------------------------------------------------------------------------
-- Human decisions and outputs
-- ---------------------------------------------------------------------------

create table intake.review_queue (
  id                 bigint generated always as identity primary key,
  kind               text not null check (kind in (
                       'no_identifier', 'placeholder', 'ai_invalid', 'low_confidence',
                       'possible_merge', 'name_mismatch', 'hubspot_duplicates')),
  blocking           boolean not null,        -- true: the lead waits for a human (it is NOT lost)
  raw_event_id       bigint references intake.raw_events (id),
  contact_id         uuid references intake.contacts (id),
  related_contact_id uuid references intake.contacts (id),
  inquiry_id         bigint references intake.inquiries (id),
  note               text,
  status             text not null default 'open' check (status in ('open', 'resolved')),
  resolution         text,
  created_at         timestamptz not null default now(),
  resolved_at        timestamptz
);

create unique index review_queue_open_unique on intake.review_queue
  (kind, coalesce(raw_event_id, 0), coalesce(contact_id, '00000000-0000-0000-0000-000000000000'::uuid),
   coalesce(related_contact_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where status = 'open';

-- Every external action is one outbox row: retried with backoff, never done twice.
--   hubspot_sync   contact (search → update or create), deal, note    (one per inquiry)
--   hubspot_note   a later message added to the same contact/deal     (one per raw event)
--   slack_notify   message to the sales channel                       (one per inquiry)
--   reply_draft    AI reply saved as a Gmail draft (or HubSpot note)  (one per inquiry)
create table intake.outbox (
  id              bigint generated always as identity primary key,
  kind            text not null check (kind in ('hubspot_sync', 'hubspot_note', 'slack_notify', 'reply_draft')),
  dedup_key       text not null unique,
  inquiry_id      bigint not null references intake.inquiries (id),
  raw_event_id    bigint references intake.raw_events (id),
  depends_on      bigint references intake.outbox (id),  -- runs only after this one is sent
  status          text not null default 'pending' check (status in ('pending', 'processing', 'sent', 'failed', 'dead')),
  attempts        int not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until    timestamptz,
  last_error      text,
  state           jsonb not null default '{}',  -- checkpoints: ids already created survive a retry
  payload         jsonb not null default '{}',  -- e.g. the text of a later message for hubspot_note
  created_at      timestamptz not null default now(),
  sent_at         timestamptz
);

create index outbox_claimable on intake.outbox (next_attempt_at)
  where status in ('pending', 'failed', 'processing');
create index outbox_inquiry on intake.outbox (inquiry_id);

create table intake.ops_alerts (
  key          text primary key,
  last_sent_at timestamptz not null,
  count        int not null default 1
);

-- ---------------------------------------------------------------------------
-- RLS on everywhere, no policies. Only the security definer functions reach the data.
-- ---------------------------------------------------------------------------

alter table intake.settings            enable row level security;
alter table intake.placeholder_values  enable row level security;
alter table intake.raw_events          enable row level security;
alter table intake.contacts            enable row level security;
alter table intake.contact_identifiers enable row level security;
alter table intake.inquiries           enable row level security;
alter table intake.inquiry_events      enable row level security;
alter table intake.review_queue        enable row level security;
alter table intake.outbox              enable row level security;
alter table intake.ops_alerts          enable row level security;

insert into intake.placeholder_values (kind, value_normalized) values
  ('email', 'test@test.com'), ('email', 'test@example.com'), ('email', 'a@a.com'),
  ('email', 'asdf@asdf.com'), ('email', 'no@email.com'), ('email', 'noemail@noemail.com'),
  ('email', 'example@example.com'), ('email', 'email@email.com'), ('email', 'none@none.com'),
  ('phone', '+61400000000'), ('phone', '+61412345678'), ('phone', '+61411111111'),
  ('phone', '+61499999999'), ('phone', '+61200000000');
