# Audit Decision Deep Links

Every audit decision has a stable URL, so an operator can paste a link into an
incident ticket and a reviewer lands on that exact record.

- UI: `/activity?entry=<auditEntryId>`
- API: `GET /api/audit/<auditEntryId>`

Implementation: [`src/lib/audit/selection.ts`](../src/lib/audit/selection.ts),
[`src/components/activity-timeline.tsx`](../src/components/activity-timeline.tsx), and
`src/app/api/audit/[id]/route.ts`.

---

## Access rules

| Caller | Own record | Another account's record | Missing record |
| --- | --- | --- | --- |
| No session | `401` | `401` | `401` |
| `viewer` / `operator` | `200` + redacted entry | `404` | `404` |

The lookup is scoped to the authenticated user on the server, not in the
browser. A record owned by another account produces the same status and the
same body as an id that never existed:

```json
{ "error": "Audit entry not found.", "code": "audit_entry_not_found" }
```

That is deliberate: a different response for "exists but not yours" would let a
caller enumerate other accounts' audit ids. Credential-shaped fields are passed
through the same redaction as audit exports before the record leaves the route.

---

## Reproducible example

1. Sign in and copy the `fortexa_session` cookie.
2. List your entries and take one `id`:

       curl -s --cookie "fortexa_session=$SESSION" \
         http://localhost:3000/api/audit?limit=1

   Expected output (abridged):

   ```json
   {
     "entries": [{ "id": "0f0c1c1e-9f6a-4a3c-9d3f-1f0a2b3c4d5e", "decision": "APPROVE" }],
     "userId": "operator-1",
     "pagination": { "limit": 1, "offset": 0, "nextCursor": "1" }
   }
   ```

3. Fetch that one record:

       curl -s --cookie "fortexa_session=$SESSION" \
         http://localhost:3000/api/audit/0f0c1c1e-9f6a-4a3c-9d3f-1f0a2b3c4d5e

   Expected output (abridged):

   ```json
   {
     "entry": {
       "id": "0f0c1c1e-9f6a-4a3c-9d3f-1f0a2b3c4d5e",
       "decision": "APPROVE",
       "entryHash": "6f1a…"
     }
   }
   ```

4. Open the same id in the UI:

       http://localhost:3000/activity?entry=0f0c1c1e-9f6a-4a3c-9d3f-1f0a2b3c4d5e

   Expected behaviour: the timeline loads, the decision is highlighted, and the
   selected-decision panel shows the record. Closing the panel and pressing the
   browser back button reopens the same record.

---

## Behaviour contract

- **Direct links** — on load the timeline reads `entry` from the URL and asks
  the server for that record. A record outside the current page still resolves.
- **History** — selecting a decision calls `history.pushState`; `popstate`
  re-reads the URL, so back/forward move between decisions without a reload.
- **Filters** — only the `entry` parameter is written. Existing list filters
  (`from`, `to`, `decision`, `domain`, `actionId`) and the URL hash are kept.
- **Races** — each selection gets a request token; a response whose token is no
  longer current is discarded, so a slow earlier lookup cannot overwrite a newer
  selection.
- **Deleted records** — a `404`, a network failure, and an inaccessible record
  all render the same "This decision is no longer available." state.

---

## Tests

    npx vitest run src/lib/audit/selection.test.ts "src/app/api/audit/[id]/route.test.ts" src/components/activity-timeline.test.ts

Expected output:

    Test Files  3 passed (3)
         Tests  N passed (N)

The suites cover cross-account lookup, late responses, back navigation, deleted
records, direct links, filter preservation, and response redaction.
