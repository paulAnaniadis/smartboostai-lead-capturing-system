# Loom script (~5 minutes)

> Σημειώσεις για τον Paul είναι σε quote, στα ελληνικά. Ό,τι άλλο το λες στα αγγλικά.
> Πριν πατήσεις record:
> - Κάνε reset (SETUP.el.md §7).
> - Άνοιξε 5 tabs: n8n (λίστα workflows), HubSpot Contacts, HubSpot Deals, Slack `#sales-leads`, Gmail Drafts.
> - Άνοιξε και ένα PowerShell με τα env vars ήδη ορισμένα.
> - Μεγάλωσε τη γραμματοσειρά του terminal.

---

**0:00 Intro (20s)**
"Hi, I'm Paul from SmartBoostAI. I built a working version of your lead intake so you can see exactly
how it behaves before we start. Email, website form and WhatsApp in; AI qualification; HubSpot without
duplicates; Slack for hot leads; reply drafts for review."

**0:20 The architecture in one picture (40s)**
> Δείξε τη λίστα των workflows στο n8n και το διάγραμμα του README.

"Every message is saved to a small database first, exactly once, before anything else happens. So if
HubSpot or OpenAI is down for an hour, nothing is lost: it is retried. The database is also the
system's memory of *people*: that's what lets it recognise the same person across email, the website
and WhatsApp."

**1:00 Scenario 1: a hot lead from the website (60s)**
> Συμπλήρωσε τη Demo form του n8n με τα στοιχεία της Sarah (SETUP §7) ή τρέξε `node hubspot-intake/scripts/demo.mjs 1`.
> Όσο περιμένεις (~1 λεπτό), δείξε το execution του «3 Process».

"Sarah from a dental group fills in the form: four clinics, budget approved, wants a call this week."
> Δείξε: επαφή στο HubSpot (όνομα, email, κινητό σε +61), deal, μήνυμα στο Slack με links προς επαφή και deal (θέλουν `portal_id`),
> draft στο Gmail.

"The AI classified it as sales, high priority, extracted the company and interest. The contact and a
deal were created, Slack was notified because it's high priority, and a reply is waiting in Gmail
drafts. Nothing is sent to the customer without a human."

**2:00 Scenario 2: the same person on WhatsApp (60s), the key moment**
> `node hubspot-intake/scripts/demo.mjs 2`. Περιμένει 60" σιωπής για να ενώσει τα 2 μηνύματα.

"Now Sarah messages on WhatsApp. Two messages, no email, a different display name. Most setups create a
second contact here. This one matches her by mobile number."
> Δείξε: η ίδια επαφή, **ένα** deal, νέο note «Follow-up» στο deal και στην επαφή.

"Same contact, same deal, the follow-up is a note on the deal. Phone first, then email: that's the
identity rule, and it works across channels."

**3:00 Scenario 3 & 4: double submit and spam (40s)**
> `node hubspot-intake/scripts/demo.mjs 3` και αμέσως μετά `node hubspot-intake/scripts/demo.mjs 4`.

"Someone double-clicks submit: stored once. And an SEO pitch: the AI marks it irrelevant, nothing
touches HubSpot. Auto-replies and newsletters are filtered even before the AI, so they cost nothing."

**3:40 Scenario 5: a service request (30s)**
> `node hubspot-intake/scripts/demo.mjs 5`

"An existing customer has a problem. It's recorded as a service inquiry with a draft reply, but it
doesn't ping the sales channel."

**4:10 What happens when something breaks (40s)**
> Δείξε το `#automation-alerts` και το workflow «5 Monitor». Αν θες, δείξε το `intake.open_reviews`.

"If HubSpot rejects something, a message keeps failing, or the AI isn't sure, it lands in an alerts
channel: never silently dropped. If two records look like the same person but the details conflict,
it is *not* merged automatically. A human decides. Retries continue from where they stopped, so a
crash can't create a duplicate deal."

**4:50 Close (20s)**
"All of it is JSON workflows you can import, plus a short setup guide. Everything is configurable:
channels, priorities, pipeline, the tone of the drafts. Happy to walk you through it on a call."

---

> Αν ρωτήσει «γιατί βάση και όχι μόνο HubSpot search;»:
> "HubSpot's search is eventually consistent: a contact created a few seconds ago may not be found yet,
> so two messages close together create duplicates. The database answers instantly and atomically."
