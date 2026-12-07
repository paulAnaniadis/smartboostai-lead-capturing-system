-- HubSpot Lead Intake: functions (the API that n8n and the WhatsApp receiver call).
-- All security definer with a fixed search_path. n8n_app has EXECUTE only.

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- One ingest at a time. Two messages from the same person arriving in the same second
-- (WhatsApp + email) must not both see "no such contact" and create two contacts.
-- Lead volume is small, so a single lock is simpler and safer than per-identifier locks.
create or replace function intake._ingest_lock() returns void
language sql as $$
  select pg_advisory_xact_lock(hashtextextended('intake:ingest', 0));
$$;

create or replace function intake._open_review(
  p_kind text, p_blocking boolean, p_raw_event_id bigint,
  p_contact_id uuid default null, p_related_contact_id uuid default null,
  p_inquiry_id bigint default null, p_note text default null
) returns void
language sql as $$
  insert into intake.review_queue (kind, blocking, raw_event_id, contact_id, related_contact_id, inquiry_id, note)
  values (p_kind, p_blocking, p_raw_event_id, p_contact_id, p_related_contact_id, p_inquiry_id, p_note)
  on conflict do nothing;
$$;

create or replace function intake._settings() returns intake.settings
language sql stable as $$
  select * from intake.settings where id;
$$;

-- ---------------------------------------------------------------------------
-- Capture: stores the event as received. Idempotent.
-- ---------------------------------------------------------------------------

-- Returns created=false when the event was already stored: the same Message-ID / wamid /
-- submission id, or (website only) the same content inside 10 minutes (double submit).
create or replace function intake.capture_raw_event(
  p_channel text, p_external_id text, p_sender text, p_occurred_at timestamptz,
  p_payload jsonb, p_content_hash text default null
) returns table (raw_event_id bigint, created boolean)
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  v_id bigint;
begin
  if p_external_id is null or length(trim(p_external_id)) = 0 then
    raise exception 'capture_raw_event: external_id is required';
  end if;
  if p_channel not in ('email', 'website', 'whatsapp') then
    raise exception 'capture_raw_event: unknown channel %', p_channel;
  end if;

  if p_channel = 'website' and p_content_hash is not null then
    -- Serialize website captures so two identical submissions in the same second
    -- cannot both pass the check below.
    perform pg_advisory_xact_lock(hashtextextended('intake:web:' || p_content_hash, 0));
    select r.id into v_id from raw_events r
    where r.channel = 'website' and r.content_hash = p_content_hash
      and r.received_at > now() - interval '10 minutes'
    order by r.id limit 1;
    if v_id is not null then
      return query select v_id, false;
      return;
    end if;
  end if;

  insert into raw_events (channel, external_id, sender, content_hash, occurred_at, payload)
  values (p_channel, trim(p_external_id), nullif(lower(trim(p_sender)), ''), p_content_hash,
          coalesce(p_occurred_at, now()), coalesce(p_payload, '{}'))
  on conflict on constraint raw_events_dedup do nothing
  returning id into v_id;

  if v_id is null then
    select r.id into v_id from raw_events r where r.channel = p_channel and r.external_id = trim(p_external_id);
    return query select v_id, false;
    return;
  end if;
  return query select v_id, true;
end;
$$;

-- ---------------------------------------------------------------------------
-- Processing: claim units, then failed / review / ignored / ingest.
-- A unit is one email, one form submission, or a burst of WhatsApp messages from one sender
-- (people write "Hi" / "I need a quote" / "for 3 offices" as three messages).
-- ---------------------------------------------------------------------------

create or replace function intake.claim_units(p_limit int default 10, p_lease interval default interval '5 minutes')
returns table (raw_event_ids bigint[], channel text, sender text, occurred_at timestamptz,
               attempts int, payloads jsonb, settings jsonb)
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  s settings;
begin
  s := _settings();
  return query
  with candidates as (
    select r.id from raw_events r
    where ((r.status in ('pending', 'failed') and r.next_attempt_at <= now())
           or (r.status = 'processing' and r.locked_until < now()))
      and (r.channel <> 'whatsapp'
           -- WhatsApp: wait until the sender has been quiet for wa_burst ...
           or not exists (select 1 from raw_events r2
                          where r2.channel = 'whatsapp' and r2.sender = r.sender
                            and r2.status in ('pending', 'processing', 'failed')
                            and r2.received_at > now() - s.wa_burst)
           -- ... but never wait longer than wa_burst_max.
           or r.received_at < now() - s.wa_burst_max)
    order by r.next_attempt_at, r.id
    limit p_limit
    for update skip locked
  ), upd as (
    update raw_events r
    set status = 'processing', locked_until = now() + p_lease, attempts = r.attempts + 1
    from candidates c where r.id = c.id
    returning r.*
  ), grouped as (
    select case when u.channel = 'whatsapp' then 'wa:' || coalesce(u.sender, u.id::text) else 'id:' || u.id end as unit_key,
           u.*
    from upd u
  )
  select array_agg(g.id order by g.occurred_at, g.id),
         min(g.channel), min(g.sender), min(g.occurred_at), max(g.attempts),
         jsonb_agg(g.payload || jsonb_build_object('_raw_event_id', g.id, '_occurred_at', g.occurred_at)
                   order by g.occurred_at, g.id),
         s.config || jsonb_build_object('dedup_window', s.dedup_window::text)
  from grouped g
  group by g.unit_key
  order by min(g.id);  -- every claimed event is returned (no limit here, or some would wait for the lease)
end;
$$;

-- Transient problem (AI or database unavailable): backoff 2, 4, 8, 16 minutes, then dead.
create or replace function intake.mark_failed(p_raw_event_ids bigint[], p_error text, p_max_attempts int default 5)
returns jsonb
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  v_attempts int;
  v_dead boolean;
begin
  select max(attempts) into v_attempts from raw_events where id = any (p_raw_event_ids);
  if v_attempts is null then
    raise exception 'mark_failed: raw events % not found', p_raw_event_ids;
  end if;
  v_dead := v_attempts >= p_max_attempts;
  update raw_events
  set status = case when v_dead then 'dead'::raw_status else 'failed'::raw_status end,
      last_error = left(p_error, 4000), locked_until = null,
      next_attempt_at = now() + make_interval(mins => power(2, greatest(v_attempts, 1))::int)
  where id = any (p_raw_event_ids) and status = 'processing';
  return jsonb_build_object('status', case when v_dead then 'dead' else 'failed' end,
                            'attempts', v_attempts, 'alert', v_dead);
end;
$$;

-- Deterministic problem (no contact details, AI answer unusable, low confidence):
-- the lead waits for a human. It is kept, never dropped.
create or replace function intake.mark_review(p_raw_event_ids bigint[], p_kind text, p_note text default null,
                                              p_classification jsonb default null)
returns void
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  v_first bigint;
begin
  update raw_events
  set status = 'needs_review', locked_until = null, last_error = p_note,
      classification = coalesce(p_classification, classification)
  where id = any (p_raw_event_ids) and status <> 'processed';
  if not found then
    raise exception 'mark_review: raw events % not found or already processed', p_raw_event_ids;
  end if;
  select min(x) into v_first from unnest(p_raw_event_ids) x;
  perform _open_review(p_kind, true, v_first, null, null, null, p_note);
end;
$$;

-- Not a lead (spam, newsletter, automated mail). Kept for audit; payload purged after 30 days.
create or replace function intake.mark_ignored(p_raw_event_ids bigint[], p_reason text, p_classification jsonb default null)
returns void
language sql security definer set search_path = intake, pg_temp as $$
  update raw_events
  set status = 'ignored', locked_until = null, last_error = p_reason, processed_at = now(),
      classification = coalesce(p_classification, classification)
  where id = any (p_raw_event_ids) and status <> 'processed';
$$;

create or replace function intake.reprocess_raw_event(p_raw_event_id bigint) returns boolean
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  v_ok boolean;
begin
  update raw_events
  set status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = null
  where id = p_raw_event_id and status in ('needs_review', 'dead', 'failed', 'ignored');
  v_ok := found;
  if v_ok then
    update review_queue set status = 'resolved', resolution = 'reprocess', resolved_at = now()
    where raw_event_id = p_raw_event_id and blocking and status = 'open';
  end if;
  return v_ok;
end;
$$;

-- ---------------------------------------------------------------------------
-- ingest_lead: identity + inquiry dedup in one transaction.
--
-- p_lead (built by intake-core `decide`):
-- { channel, category: sales|service, priority: high|normal|low,
--   first_name, last_name, full_name, name_tokens[], company,
--   phones: [{e164, raw, origin}], emails: [{value, raw, origin}],
--   subject, summary, interest, message, confidence, context{} }
-- ---------------------------------------------------------------------------

create or replace function intake.ingest_lead(p_raw_event_ids bigint[], p_lead jsonb, p_classification jsonb default null)
returns jsonb
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  s            settings;
  v_ids        bigint[];
  v_first      bigint;
  v_at         timestamptz;
  v_category   text := p_lead->>'category';
  v_priority   text := coalesce(p_lead->>'priority', 'normal');
  v_phones     text[];
  v_emails     text[];
  v_dropped    text[];
  v_matched    uuid[];
  v_contact    uuid;
  v_created    boolean := false;
  v_tokens     text[];
  v_old_tokens text[];
  v_inq        bigint;
  v_action     text;
  v_sync       bigint;
  v_returning  boolean := false;
  v_reviews    jsonb := '[]';
  v_other      uuid;
begin
  -- Lock the unit's raw events. Already processed ones are skipped (idempotent re-ingest).
  perform 1 from raw_events where id = any (p_raw_event_ids) for update;
  select array_agg(id order by id) into v_ids from raw_events
  where id = any (p_raw_event_ids) and status <> 'processed';

  if v_ids is null then
    if not exists (select 1 from raw_events where id = any (p_raw_event_ids)) then
      raise exception 'ingest_lead: raw events % not found', p_raw_event_ids;
    end if;
    return jsonb_build_object(
      'status', 'already_processed',
      'inquiries', coalesce((select jsonb_agg(distinct ie.inquiry_id) from inquiry_events ie
                             where ie.raw_event_id = any (p_raw_event_ids)), '[]'));
  end if;

  if v_category is null or v_category not in ('sales', 'service') then
    raise exception 'ingest_lead: lead.category must be sales or service, got %', v_category;
  end if;
  if v_priority not in ('high', 'normal', 'low') then
    raise exception 'ingest_lead: invalid priority %', v_priority;
  end if;

  perform _ingest_lock();
  s := _settings();
  v_first := v_ids[1];
  select min(occurred_at) into v_at from raw_events where id = any (v_ids);

  -- 1. Identifiers. A format error here is a bug upstream: raise (→ failed, retried, alerted),
  --    never store garbage.
  select coalesce(array_agg(distinct p order by p), '{}') into v_phones
  from (select x->>'e164' as p from jsonb_array_elements(coalesce(p_lead->'phones', '[]')) x) t
  where p is not null;
  select coalesce(array_agg(distinct e order by e), '{}') into v_emails
  from (select lower(trim(x->>'value')) as e from jsonb_array_elements(coalesce(p_lead->'emails', '[]')) x) t
  where e is not null and e <> '';

  if exists (select 1 from unnest(v_phones) p where p !~ '^\+[1-9][0-9]{7,14}$') then
    raise exception 'ingest_lead: invalid phone format in %', v_phones;
  end if;
  if exists (select 1 from unnest(v_emails) e where e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') then
    raise exception 'ingest_lead: invalid email format in %', v_emails;
  end if;

  -- 2. Placeholders (test@test.com, 0400 000 000) are dropped.
  select coalesce(array_agg(pv.value_normalized), '{}') into v_dropped
  from placeholder_values pv
  where (pv.kind = 'phone' and pv.value_normalized = any (v_phones))
     or (pv.kind = 'email' and pv.value_normalized = any (v_emails));
  v_phones := array(select p from unnest(v_phones) p where p <> all (v_dropped));
  v_emails := array(select e from unnest(v_emails) e where e <> all (v_dropped));

  if cardinality(v_phones) = 0 and cardinality(v_emails) = 0 then
    update raw_events
    set status = 'needs_review', locked_until = null, classification = coalesce(p_classification, classification),
        last_error = case when cardinality(v_dropped) > 0 then 'placeholder identifiers' else 'no identifier' end
    where id = any (v_ids);
    perform _open_review(case when cardinality(v_dropped) > 0 then 'placeholder' else 'no_identifier' end,
                         true, v_first, null, null, null,
                         case when cardinality(v_dropped) > 0
                              then 'Only placeholder details: ' || array_to_string(v_dropped, ', ')
                              else 'Neither a phone nor an email' end);
    return jsonb_build_object('status', 'needs_review',
                              'review', case when cardinality(v_dropped) > 0 then 'placeholder' else 'no_identifier' end);
  end if;

  -- 3. Who is this? Any known phone or email.
  v_tokens := coalesce(array(select jsonb_array_elements_text(coalesce(p_lead->'name_tokens', '[]'))), '{}');

  select coalesce(array_agg(distinct coalesce(c.merged_into, c.id)), '{}') into v_matched
  from contact_identifiers ci join contacts c on c.id = ci.contact_id
  where (ci.kind = 'phone' and ci.value_normalized = any (v_phones))
     or (ci.kind = 'email' and ci.value_normalized = any (v_emails));

  if cardinality(v_matched) = 0 then
    insert into contacts (first_name, last_name, full_name, company, name_tokens, last_activity_at)
    values (nullif(trim(p_lead->>'first_name'), ''), nullif(trim(p_lead->>'last_name'), ''),
            nullif(trim(p_lead->>'full_name'), ''), nullif(trim(p_lead->>'company'), ''), v_tokens, v_at)
    returning id into v_contact;
    v_created := true;
  else
    -- Phone first (a phone number is personal; an email may be shared or changed), then email.
    select coalesce(c.merged_into, c.id) into v_contact
    from jsonb_array_elements(coalesce(p_lead->'phones', '[]')) with ordinality x(j, ord)
    join contact_identifiers ci on ci.kind = 'phone' and ci.value_normalized = x.j->>'e164'
    join contacts c on c.id = ci.contact_id
    order by x.ord limit 1;
    if v_contact is null then
      select coalesce(c.merged_into, c.id) into v_contact
      from jsonb_array_elements(coalesce(p_lead->'emails', '[]')) with ordinality x(j, ord)
      join contact_identifiers ci on ci.kind = 'email' and ci.value_normalized = lower(trim(x.j->>'value'))
      join contacts c on c.id = ci.contact_id
      order by x.ord limit 1;
    end if;

    -- Fill gaps, never overwrite.
    select name_tokens into v_old_tokens from contacts where id = v_contact;
    update contacts
    set first_name  = coalesce(first_name, nullif(trim(p_lead->>'first_name'), '')),
        last_name   = coalesce(last_name, nullif(trim(p_lead->>'last_name'), '')),
        full_name   = coalesce(full_name, nullif(trim(p_lead->>'full_name'), '')),
        company     = coalesce(company, nullif(trim(p_lead->>'company'), '')),
        name_tokens = case when cardinality(name_tokens) = 0 then v_tokens else name_tokens end
    where id = v_contact;

    -- The details point to two different people: attach to the phone's contact and ask a
    -- human. Never merge automatically.
    foreach v_other in array v_matched loop
      if v_other <> v_contact then
        perform _open_review('possible_merge', false, v_first, v_contact, v_other, null,
                             'The details of this message match more than one contact');
        v_reviews := v_reviews || jsonb_build_object('kind', 'possible_merge', 'related_contact_id', v_other);
      end if;
    end loop;

    -- Same phone/email, completely different name (shared office phone, assistant writing
    -- for a manager): attach + flag.
    if cardinality(v_old_tokens) > 0 and cardinality(v_tokens) > 0 and not (v_old_tokens && v_tokens) then
      perform _open_review('name_mismatch', false, v_first, v_contact, null, null,
                           format('Known name: %s · new name: %s',
                                  array_to_string(v_old_tokens, ' '), array_to_string(v_tokens, ' ')));
      v_reviews := v_reviews || jsonb_build_object('kind', 'name_mismatch');
    end if;
  end if;

  -- New identifiers. Ones that already belong to someone else are skipped (unique).
  insert into contact_identifiers (contact_id, kind, value_normalized, value_raw, origin, first_raw_event_id)
  select v_contact, 'phone', x->>'e164', x->>'raw', coalesce(x->>'origin', 'unknown'), v_first
  from jsonb_array_elements(coalesce(p_lead->'phones', '[]')) x
  where x->>'e164' = any (v_phones)
  on conflict (kind, value_normalized) do nothing;

  insert into contact_identifiers (contact_id, kind, value_normalized, value_raw, origin, first_raw_event_id)
  select v_contact, 'email', lower(trim(x->>'value')), x->>'raw', coalesce(x->>'origin', 'unknown'), v_first
  from jsonb_array_elements(coalesce(p_lead->'emails', '[]')) x
  where lower(trim(x->>'value')) = any (v_emails)
  on conflict (kind, value_normalized) do nothing;

  -- 4. Inquiry. Same person + same category inside the window (counted from when the inquiry
  --    opened, using the time the message was SENT, so a backlog after downtime still
  --    dedups correctly) = the same inquiry: a touch, not a new deal.
  select i.id into v_inq
  from inquiries i
  where i.contact_id = v_contact and i.category = v_category
    and i.first_seen_at > v_at - s.dedup_window
    and i.first_seen_at < v_at + s.dedup_window
  order by i.first_seen_at desc
  limit 1;

  if v_inq is not null then
    v_action := 'touch';
    insert into inquiry_events (raw_event_id, inquiry_id, kind)
    select x, v_inq, 'touch' from unnest(v_ids) x
    on conflict do nothing;
    update inquiries
    set touch_count = touch_count + 1, last_touch_at = greatest(last_touch_at, v_at),
        priority = case when v_priority = 'high' then 'high' else priority end
    where id = v_inq;

    select o.id into v_sync from outbox o where o.dedup_key = 'hubspot_sync:' || v_inq;
    insert into outbox (kind, dedup_key, inquiry_id, raw_event_id, depends_on, payload)
    values ('hubspot_note', 'hubspot_note:' || v_first, v_inq, v_first, v_sync,
            jsonb_build_object('channel', p_lead->>'channel', 'summary', p_lead->>'summary',
                               'message', p_lead->>'message', 'occurred_at', v_at))
    on conflict (dedup_key) do nothing;
  else
    v_action := 'created';
    v_returning := exists (select 1 from inquiries i where i.contact_id = v_contact and i.category = v_category);
    insert into inquiries (contact_id, channel, category, priority, subject, summary, interest, message, context,
                           first_seen_at, last_touch_at, is_returning)
    values (v_contact, p_lead->>'channel', v_category, v_priority, p_lead->>'subject', p_lead->>'summary',
            p_lead->>'interest', p_lead->>'message', coalesce(p_lead->'context', '{}'), v_at, v_at, v_returning)
    returning id into v_inq;
    insert into inquiry_events (raw_event_id, inquiry_id, kind)
    select x, v_inq, case when x = v_first then 'created' else 'touch' end from unnest(v_ids) x;
    insert into outbox (kind, dedup_key, inquiry_id, raw_event_id)
    values ('hubspot_sync', 'hubspot_sync:' || v_inq, v_inq, v_first);
  end if;

  -- 5. Close.
  update contacts set last_activity_at = greatest(last_activity_at, v_at) where id = v_contact;
  update raw_events
  set status = 'processed', processed_at = now(), locked_until = null, last_error = null,
      classification = coalesce(p_classification, classification)
  where id = any (v_ids);
  update review_queue set status = 'resolved', resolution = 'auto: ingested', resolved_at = now()
  where raw_event_id = any (v_ids) and blocking and status = 'open';

  return jsonb_build_object(
    'status', 'processed',
    'contact_id', v_contact,
    'contact_created', v_created,
    'inquiry_id', v_inq,
    'action', v_action,
    'is_returning', v_returning,
    'dropped_placeholders', to_jsonb(v_dropped),
    'reviews', v_reviews);
end;
$$;

-- ---------------------------------------------------------------------------
-- Outbox
-- ---------------------------------------------------------------------------

-- Everything one delivery step needs, in one row.
create or replace function intake._outbox_item(p_outbox_id bigint) returns jsonb
language sql stable set search_path = intake, pg_temp as $$
  select jsonb_build_object(
    'outbox_id', o.id, 'kind', o.kind, 'attempts', o.attempts, 'state', o.state, 'payload', o.payload,
    'inquiry', jsonb_build_object(
      'id', i.id, 'channel', i.channel, 'category', i.category, 'priority', i.priority,
      'subject', i.subject, 'summary', i.summary, 'interest', i.interest, 'message', i.message,
      'context', i.context, 'first_seen_at', i.first_seen_at, 'is_returning', i.is_returning,
      'touch_count', i.touch_count, 'hubspot_deal_id', i.hubspot_deal_id),
    'contact', jsonb_build_object(
      'id', c.id, 'first_name', c.first_name, 'last_name', c.last_name, 'full_name', c.full_name,
      'company', c.company, 'hubspot_contact_id', c.hubspot_contact_id,
      'phones', coalesce((select jsonb_agg(ci.value_normalized order by ci.id) from contact_identifiers ci
                          where ci.contact_id = c.id and ci.kind = 'phone'), '[]'),
      'emails', coalesce((select jsonb_agg(ci.value_normalized order by ci.id) from contact_identifiers ci
                          where ci.contact_id = c.id and ci.kind = 'email'), '[]'),
      'previous_inquiries', (select count(*) from inquiries i2 where i2.contact_id = c.id and i2.id <> i.id)),
    'source_event', (select jsonb_build_object('channel', r.channel, 'payload', r.payload)
                     from raw_events r where r.id = coalesce(o.raw_event_id,
                       (select min(ie.raw_event_id) from inquiry_events ie where ie.inquiry_id = i.id))),
    'flags', coalesce((select jsonb_agg(distinct rq.kind) from review_queue rq
                       where rq.status = 'open' and not rq.blocking
                         and (rq.contact_id = c.id or rq.related_contact_id = c.id)), '[]'),
    'settings', (select st.config from settings st where st.id))
  from outbox o
  join inquiries i on i.id = o.inquiry_id
  join contacts c on c.id = coalesce((select merged_into from contacts where id = i.contact_id), i.contact_id)
  where o.id = p_outbox_id;
$$;

create or replace function intake.claim_outbox(p_limit int default 10, p_lease interval default interval '5 minutes')
returns table (outbox_id bigint, kind text, attempts int, item jsonb)
language plpgsql security definer set search_path = intake, pg_temp as $$
begin
  return query
  with picked as (
    select o.id from outbox o
    where ((o.status in ('pending', 'failed') and o.next_attempt_at <= now())
           or (o.status = 'processing' and o.locked_until < now()))
      and (o.depends_on is null
           or exists (select 1 from outbox d where d.id = o.depends_on and d.status = 'sent'))
    order by o.next_attempt_at, o.id
    limit p_limit
    for update skip locked
  ), upd as (
    update outbox o
    set status = 'processing', locked_until = now() + p_lease, attempts = o.attempts + 1
    from picked where o.id = picked.id
    returning o.id, o.kind, o.attempts
  )
  select u.id, u.kind, u.attempts, _outbox_item(u.id) from upd u order by u.id;
end;
$$;

-- Checkpoint after each successful external call (e.g. "contact 123 exists"), so a retry
-- continues from there instead of creating it again.
create or replace function intake.save_outbox_progress(p_outbox_id bigint, p_state jsonb) returns void
language sql security definer set search_path = intake, pg_temp as $$
  update outbox set state = state || coalesce(p_state, '{}'), locked_until = now() + interval '5 minutes'
  where id = p_outbox_id and status = 'processing';
$$;

-- Done. For hubspot_sync this also stores the HubSpot ids and queues what comes next
-- (Slack for important sales inquiries, the reply draft).
create or replace function intake.complete_outbox(p_outbox_id bigint, p_result jsonb default '{}')
returns jsonb
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  o        outbox%rowtype;
  i        inquiries%rowtype;
  cfg      jsonb;
  v_hs     text := nullif(p_result->>'contact_id', '');
  v_deal   text := nullif(p_result->>'deal_id', '');
  v_other  uuid;
  v_contact uuid;
  v_queued text[] := '{}';
begin
  select * into o from outbox where id = p_outbox_id for update;
  if not found then
    raise exception 'outbox % not found', p_outbox_id;
  end if;
  if o.status = 'sent' then
    return jsonb_build_object('status', 'already_sent');
  end if;

  update outbox set status = 'sent', sent_at = now(), locked_until = null, last_error = null,
                    state = state || coalesce(p_result, '{}')
  where id = o.id;

  if o.kind = 'hubspot_sync' then
    select * into i from inquiries where id = o.inquiry_id;
    select coalesce(merged_into, id) into v_contact from contacts where id = i.contact_id;
    if v_hs is not null then
      -- Another of our contacts already points at this HubSpot record: HubSpot thinks they are
      -- one person. Keep both links and ask a human.
      for v_other in select c.id from contacts c
                     where c.hubspot_contact_id = v_hs and c.id <> v_contact and c.merged_into is null loop
        perform _open_review('possible_merge', false, o.raw_event_id, v_contact, v_other, i.id,
                             'Both contacts map to the same HubSpot contact ' || v_hs);
      end loop;
      update contacts set hubspot_contact_id = v_hs where id = v_contact;
    end if;
    if v_deal is not null then
      update inquiries set hubspot_deal_id = v_deal where id = i.id;
    end if;
    if jsonb_array_length(coalesce(p_result->'hubspot_duplicates', '[]')) > 1 then
      perform _open_review('hubspot_duplicates', false, o.raw_event_id, v_contact, null, i.id,
                           'HubSpot already has several contacts with these details: '
                           || (select string_agg(x, ', ') from jsonb_array_elements_text(p_result->'hubspot_duplicates') x));
    end if;

    select config into cfg from settings where id;
    if i.priority in (select jsonb_array_elements_text(coalesce(cfg->'slack'->'notify_priorities', '["high"]')))
       and i.category = 'sales' then
      insert into outbox (kind, dedup_key, inquiry_id, raw_event_id, depends_on)
      values ('slack_notify', 'slack_notify:' || i.id, i.id, o.raw_event_id, o.id)
      on conflict (dedup_key) do nothing;
      v_queued := array_append(v_queued, 'slack_notify');
    end if;
    if coalesce((cfg->'drafts'->>'enabled')::boolean, true) then
      insert into outbox (kind, dedup_key, inquiry_id, raw_event_id, depends_on)
      values ('reply_draft', 'reply_draft:' || i.id, i.id, o.raw_event_id, o.id)
      on conflict (dedup_key) do nothing;
      v_queued := array_append(v_queued, 'reply_draft');
    end if;
  end if;

  return jsonb_build_object('status', 'sent', 'queued', to_jsonb(v_queued));
end;
$$;

-- p_permanent: the request itself is wrong (400, bad config): retrying will not help → dead.
create or replace function intake.mark_outbox_failed(p_outbox_id bigint, p_error text,
                                                     p_permanent boolean default false, p_max_attempts int default 6)
returns jsonb
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  v_attempts int;
  v_dead boolean;
begin
  select attempts into v_attempts from outbox where id = p_outbox_id for update;
  if not found then
    raise exception 'outbox % not found', p_outbox_id;
  end if;
  v_dead := p_permanent or v_attempts >= p_max_attempts;
  update outbox
  set status = case when v_dead then 'dead' else 'failed' end,
      last_error = left(p_error, 4000), locked_until = null,
      next_attempt_at = now() + make_interval(mins => power(2, greatest(v_attempts, 1))::int)
  where id = p_outbox_id;
  return jsonb_build_object('status', case when v_dead then 'dead' else 'failed' end,
                            'attempts', v_attempts, 'alert', v_dead);
end;
$$;

-- A dead delivery (e.g. after fixing the HubSpot token) can be retried from its checkpoint.
create or replace function intake.retry_outbox(p_outbox_id bigint) returns boolean
language sql security definer set search_path = intake, pg_temp as $$
  update outbox set status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = null
  where id = p_outbox_id and status in ('dead', 'failed')
  returning true;
$$;

-- ---------------------------------------------------------------------------
-- Human decisions
-- ---------------------------------------------------------------------------

create or replace function intake.merge_contacts(p_survivor uuid, p_merged uuid) returns void
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  s contacts%rowtype;
  m contacts%rowtype;
begin
  if p_survivor = p_merged then
    raise exception 'merge_contacts: same contact';
  end if;
  perform _ingest_lock();
  select * into s from contacts where id = p_survivor for update;
  select * into m from contacts where id = p_merged for update;
  if s.id is null or m.id is null then
    raise exception 'merge_contacts: contact not found';
  end if;
  if s.merged_into is not null or m.merged_into is not null then
    raise exception 'merge_contacts: contact already merged';
  end if;

  update contact_identifiers set contact_id = p_survivor where contact_id = p_merged;
  update inquiries set contact_id = p_survivor where contact_id = p_merged;
  update contacts
  set first_name = coalesce(first_name, m.first_name), last_name = coalesce(last_name, m.last_name),
      full_name = coalesce(full_name, m.full_name), company = coalesce(company, m.company),
      name_tokens = case when cardinality(name_tokens) = 0 then m.name_tokens else name_tokens end,
      hubspot_contact_id = coalesce(hubspot_contact_id, m.hubspot_contact_id),
      created_at = least(created_at, m.created_at),
      last_activity_at = greatest(last_activity_at, m.last_activity_at)
  where id = p_survivor;
  update contacts set merged_into = p_survivor where id = p_merged;
  update review_queue set status = 'resolved', resolution = 'merged', resolved_at = now()
  where status = 'open' and kind = 'possible_merge'
    and ((contact_id = p_survivor and related_contact_id = p_merged)
      or (contact_id = p_merged and related_contact_id = p_survivor));
end;
$$;

-- p_action: dismiss | reprocess | merge
create or replace function intake.resolve_review(p_review_id bigint, p_action text, p_data jsonb default '{}')
returns jsonb
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  q review_queue%rowtype;
begin
  select * into q from review_queue where id = p_review_id for update;
  if not found then raise exception 'review % not found', p_review_id; end if;
  if q.status <> 'open' then raise exception 'review % is already resolved', p_review_id; end if;

  case p_action
    when 'dismiss' then null;
    when 'reprocess' then
      if q.raw_event_id is null or not reprocess_raw_event(q.raw_event_id) then
        raise exception 'review % cannot be reprocessed', p_review_id;
      end if;
    when 'merge' then
      if q.contact_id is null or q.related_contact_id is null then raise exception 'merge needs two contacts'; end if;
      perform merge_contacts(coalesce((p_data->>'survivor')::uuid, q.contact_id),
                             case when (p_data->>'survivor')::uuid = q.related_contact_id
                                  then q.contact_id else q.related_contact_id end);
    else
      raise exception 'unknown action %', p_action;
  end case;

  update review_queue set status = 'resolved', resolution = p_action, resolved_at = now()
  where id = p_review_id and status = 'open';
  return jsonb_build_object('review_id', p_review_id, 'action', p_action);
end;
$$;

-- ---------------------------------------------------------------------------
-- Monitoring
-- ---------------------------------------------------------------------------

-- The same alert at most once per p_every.
create or replace function intake.ops_alert_should_send(p_key text, p_every interval default interval '1 day')
returns boolean
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  v_send boolean;
begin
  insert into ops_alerts as a (key, last_sent_at) values (p_key, now())
  on conflict (key) do update
    set last_sent_at = case when a.last_sent_at <= now() - p_every then now() else a.last_sent_at end,
        count = a.count + 1
  returning last_sent_at = now() into v_send;
  return v_send;
end;
$$;

-- Everything that needs a human, in one JSON document (the monitor turns it into alerts).
create or replace function intake.health_report() returns jsonb
language sql security definer set search_path = intake, pg_temp as $$
  select jsonb_build_object(
    'generated_at', now(),
    'dead_raw_events', (select count(*) from raw_events where status = 'dead'),
    'dead_deliveries', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'error', left(last_error, 300)))
                                 from outbox where status = 'dead'), '[]'),
    'stuck_raw_events', (select count(*) from raw_events
                         where status = 'processing' and locked_until < now() - interval '10 minutes'),
    'stuck_deliveries', (select count(*) from outbox
                         where status in ('pending', 'failed', 'processing') and created_at < now() - interval '30 minutes'),
    'waiting_for_human', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'note', note,
                                                                        'age_minutes', floor(extract(epoch from now() - created_at) / 60)))
                                   from review_queue where status = 'open' and blocking
                                     and created_at < now() - interval '1 hour'), '[]'),
    'silent_channels', coalesce((
      select jsonb_agg(jsonb_build_object('channel', h.key, 'max_silence', h.value,
                                          'last_received_at', (select max(received_at) from raw_events r where r.channel = h.key)))
      from settings st, jsonb_each_text(st.heartbeat) h
      where st.id and coalesce((select max(received_at) from raw_events r where r.channel = h.key), st.updated_at)
                      < now() - h.value::interval), '[]'),
    'last_24h', coalesce((select jsonb_object_agg(status, n) from (
                  select status::text, count(*) n from raw_events where received_at > now() - interval '24 hours'
                  group by status) t), '{}'));
$$;

-- Retention: ignored (not-a-lead) messages are other people's private messages we do not
-- need: their content goes after 30 days. Processed ones after 12 months.
create or replace function intake.purge_old_payloads() returns int
language plpgsql security definer set search_path = intake, pg_temp as $$
declare
  v_n int;
begin
  update raw_events set payload = '{}', classification = null, payload_purged_at = now()
  where payload_purged_at is null
    and ((status = 'ignored' and received_at < now() - interval '30 days')
      or (status = 'processed' and received_at < now() - interval '12 months'));
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- Non-secret settings for workflows that do not claim anything (alerts, monitor).
create or replace function intake.ops_config() returns jsonb
language sql stable security definer set search_path = intake, pg_temp as $$
  select config from settings where id;
$$;

-- Read-only views for a human in the Supabase table editor.
create or replace view intake.open_reviews with (security_invoker = true) as
  select q.id, q.kind, q.blocking, q.note, q.created_at, q.raw_event_id, r.channel, r.sender,
         r.classification->>'summary' as summary, q.contact_id, q.related_contact_id
  from intake.review_queue q left join intake.raw_events r on r.id = q.raw_event_id
  where q.status = 'open' order by q.created_at;

-- ---------------------------------------------------------------------------
-- WhatsApp receiver (Supabase Edge Function) entry point. Callable only with the
-- service_role key, and only for the whatsapp channel.
-- ---------------------------------------------------------------------------

create or replace function public.intake_capture_whatsapp(
  p_external_id text, p_sender text, p_occurred_at timestamptz, p_payload jsonb
) returns table (raw_event_id bigint, created boolean)
language sql security definer set search_path = intake, pg_temp as $$
  select * from intake.capture_raw_event('whatsapp', p_external_id, p_sender, p_occurred_at, p_payload, null);
$$;

revoke all on function public.intake_capture_whatsapp(text, text, timestamptz, jsonb) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.intake_capture_whatsapp(text, text, timestamptz, jsonb) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on function public.intake_capture_whatsapp(text, text, timestamptz, jsonb) from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.intake_capture_whatsapp(text, text, timestamptz, jsonb) to service_role;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Permissions: n8n_app sees only the API.
-- ---------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'n8n_app') then
    create role n8n_app nologin;  -- login/password are set outside the migration (see SETUP)
  end if;
end $$;

revoke all on schema intake from public;
revoke all on all tables in schema intake from public;
revoke execute on all functions in schema intake from public;
grant usage on schema intake to n8n_app;

grant execute on function
  intake.capture_raw_event(text, text, text, timestamptz, jsonb, text),
  intake.claim_units(int, interval),
  intake.mark_failed(bigint[], text, int),
  intake.mark_review(bigint[], text, text, jsonb),
  intake.mark_ignored(bigint[], text, jsonb),
  intake.reprocess_raw_event(bigint),
  intake.ingest_lead(bigint[], jsonb, jsonb),
  intake.claim_outbox(int, interval),
  intake.save_outbox_progress(bigint, jsonb),
  intake.complete_outbox(bigint, jsonb),
  intake.mark_outbox_failed(bigint, text, boolean, int),
  intake.retry_outbox(bigint),
  intake.merge_contacts(uuid, uuid),
  intake.resolve_review(bigint, text, jsonb),
  intake.ops_alert_should_send(text, interval),
  intake.health_report(),
  intake.ops_config(),
  intake.purge_old_payloads()
to n8n_app;
