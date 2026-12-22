# Runbook — accounts (TASK-232, TASK-231)

What an operator does for a person's account that the person cannot do on their own pages. Every
action here goes through the admin console, so it is audited; the SQL below only reads, on the
owner connection (the Supabase SQL editor, or `psql "$DATABASE_OWNER_URL"`).

| Symptom                                                              | Section                                                                                                    |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A person asked to delete an account their provider cannot re-confirm | [1. A deletion request from a single sign-on account](#1-a-deletion-request-from-a-single-sign-on-account) |
| A person asks what their erasure removed, and what it did not        | [2. What an erasure reaches](#2-what-an-erasure-reaches)                                                   |

## 1. A deletion request from a single sign-on account

**Why it exists.** A person who signs in with a password deletes their own account on the
account page: they type its address, then their password (and the code from their authenticator
app when two-step verification is on), and the identity provider checks them at that moment. A
person who signs in through a provider (single sign-on, for example Google) has no password here,
and the platform cannot make the provider ask them again: a browser still signed in to the
provider would answer for whoever is at it. So their **Delete my account** only records a request
— nothing is deleted, they stay signed in — and staff confirm it with the person before the
account is erased (review CC2-1, CC2-2; `app/api/account/delete/route.ts`).

**How you hear of it.**

- **The audit log — the source of truth; read it every working day.** Every request is a record
  with the action `account_deletion_requested` (the console calls it **Asked for the account to be
  deleted**; migration 077), whose actor and target are the account, with details
  `{ "via": "single_sign_on" }`. Every request is recorded, repeats included — none is ever
  dropped (`platform/auth/deletion-request.ts`; reviews R2-B L-1, R2-A N-5).
- The alert `account.deletion_requested`, tagged with the account's id (`accountId`), in the
  error reporter and the server log — raised for the first request of an account in 24 hours
  only, so ten clicks are one alert. The alert is a prompt, not the case list: a repeat within the
  day, or a request whose alert was lost (a reporter outage), is in the audit log, which is why
  the daily read above is the check, not the alerts.

**Find the request and the person's address.** The alert and the record hold only ids, and the
**Users** search matches an address or a name, never an id. Either:

- in the console (needs `admin_view_audit`): **Audit log** → filter by the action
  **Asked for the account to be deleted** → the request's line names who acted, the account, by its
  email address (an id only behind "Show details", to match the alert's `accountId`); then **Users**
  → search for that address; or
- by SQL, which gives the address and whether the account is already erased at once:

  ```sql
  select a.created_at, a.actor_id as account_id, u.email, u.display_name, u.deleted_at
    from audit_log a
    left join users u on u.id = a.actor_id
   where a.action = 'account_deletion_requested'
   order by a.created_at desc
   limit 50;
  ```

**What to do.** One case per account, however many requests it sent while the case is open. A
request recorded **after** you closed the case (the person said no, or did not confirm) is a new
case: start again at step 1.

1. **Already erased?** If `deleted_at` is set, the account is closed already: close the case,
   nothing to write.
2. **No address of record** (`email` empty): the person was told on the page to contact support
   to confirm. Do not erase on the request alone; wait for them to reach support and prove the
   account is theirs (the support channel's own identity check), then go on at step 4. With no
   contact within one month, close the case as not confirmed.
3. **Write to the address of record** — from the platform's support address, to that address
   only, never to an address given anywhere else — saying that a deletion of the account was
   asked for on the date of the request, that it cannot be undone, and asking the person to reply
   to confirm. Keep the message and the reply with your case notes.
4. **The person confirms** (a reply from the address of record, or support's check): in
   **Users**, open the account, choose **Erase account data…**, and as the reason **The person
   asked for it** (`user-request`). The request is held: a second administrator who holds
   `admin_purge_user_data` approves it in **Approvals** (the existing dual control — the one who
   asked may not approve, and nobody approves an erasure of their own account). The account is
   erased when it is approved.
5. **The person says no, or does not answer:** nothing is deleted. Do not erase the account on the
   request alone. Answer within one month of the request either way (GDPR Article 12(3)).

**The two-approver floor.** An erasure needs two different approvers (holders of
`admin_purge_user_data` and the admin area, in good standing; in a shared deployment other
workspaces' operators count too). The floor counts only approvals that cannot lapse on their own —
a role, or an entitlement without an end date: an approver whose permission comes from an
entitlement that expires can approve until then, but is not one of the two (give a lasting
permission to make someone count). Nothing the application does may leave a workspace with fewer
than two (ADR-057, "The two-approver floor"): an approver's own deletion is refused
(`account.delete_last_approver`), and so is any other change that would — a role change, a
permission or entitlement removed (an entitlement given again with an earlier or past expiry
too), a suspension or ban, an overturn that restores a restriction still in force, an erasure, a
workspace suspended or deleted (`approvals.approver_floor`). Both say how many would remain, and
whether the workspace that would fall short is the person's own or another (an operator's change
can leave another workspace short). With none left, two people need the permission; with one
left, one more. To make such a change, give the permission first, then make it. An automatic
consequence the floor stopped (the moderation agent's suspension or ban, a ban that follows an
address) is not applied and raises the alert `moderation.approver_floor`: hand the permission over,
then apply it by hand.

**A single sign-on approver's deletion request (the hand-over).** A person who approves erasures and
signs in through a provider asks for deletion like anyone else: the request is recorded with
`"handover": true` in its details and the alert is always raised. Their erasure would leave fewer
than two approvers, so it waits: give the permission to a second person (Users → the account → a
role, or an entitlement with **no end date**, with `admin_purge_user_data` — one that expires is not
counted; two people when no one else holds it), check that the workspace has two other approvers
counted (below), then carry the request out as in steps 1–5. The answer to the person is due within
one month of the request as for any other.

Who can approve now, per active workspace, counted as the code counts — by the code's own rule,
migration 077's `public.erasure_floor_lasting()`, its `approver` flag (the staff in good standing
holding both permissions, by role, inherited role or an entitlement without an end date; read-only,
as `postgres`). In a shared deployment the code also counts other workspaces' operators, which this
query leaves out: it can only under-count, the safe direction. Every active workspace has a row —
one with no approver at all shows 0.

```sql
select t.id as tenant_id, count(a.id) as approvers
  from tenants t
  left join public.erasure_floor_lasting() a on a.tenant_id = t.id and a.approver
 where t.status = 'active'
 group by t.id;
```

**What this trade-off means.** For a single sign-on account, self-service deletion is a request
answered by staff: the confirmation is an e-mail reply, which someone who also controls the
person's mailbox could give, and the erasure's clock runs from the second administrator's
approval, not from the person's click (the owner's decision on Q9, 2026-11-17).

## 2. What an erasure reaches

Since TASK-231 (ADR-060) an account is erased in one call, whichever way it was asked for: closed,
its rows purged, its id erased from the records kept for others (in every tenant, and the
deployment's own settings, role grants and tenant changes), and its sign-in identity deleted. What
the call cannot finish, `gdpr.retention-purge` resumes within 5 minutes; one not complete within 24
hours raises `gdpr.erasure_overdue` (`docs/runbooks/jobs.md` §6). No free text holds an address:
each is stored as `[address]`.

What it does not reach, and what to tell the person:

- **Database backups.** Supabase keeps daily backups, 7 of them: an erased account stays in a backup
  taken before its erasure until that backup expires, 7 days after. Point-in-time recovery is not in
  use; if it is turned on, its window replaces the 7 days (`platform/jobs/retention.ts`).
- **The audit log** keeps the account's id (no longer anyone's) as the actor or target of what was
  done (Art. 17(3)(e)), without its address or browser.
- **Logs and error reports** keep the id as a pseudonym, for the provider's configured period;
  addresses are redacted before they are written.
