# Integrations

An integration is a company system or chat assistant that works with Orco but is not an agent in
the chat. An org admin gives it a token with only the scopes it needs, under *Portfolio → Controls →
Integrations*, or on the server:

```bash
orco integration add chat-assistant --scopes people:read,act_as   # prints the token once
orco integration list
orco integration revoke chat-assistant
```

Tokens are stored only as SHA-256 hashes. A revoked token stops working at once.

## Look up a member by email (`people:read`)

An assistant usually knows a person by the email they sign in with:

```bash
curl -H "Authorization: Bearer $TOKEN" "https://orco.example.com/api/integration/people?email=ben@example.com"
# {"id": 7, "name": "ben"}
```

The match is exact and case-blind, against the logins people sign in with (`orco user email`, the
sign-in proxy or OpenID Connect). An unknown email answers 404.

## Act for a member (`act_as`)

When a person asks the assistant to do something ("mark the measuring task half done"), it makes
the change as that person: send the usual REST request with the integration token and
`X-Orco-Act-As: <their email or name>`.

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" -H "X-Orco-Act-As: ben@example.com" \
  -H "Content-Type: application/json" -d '{"progress": 50}' \
  https://orco.example.com/api/tickets/OPS-4
```

- The request runs with that member's permissions: what they could not do themselves is refused.
- Ticket history shows "ben via chat-assistant", and the audit log records the integration beside
  them.
- It reaches reading, ticket work (create, update, comment, answer, claim) and messages. Consent
  settings, approval decisions, ticket modes, guest links, tokens, the audit log and admin routes
  are refused: those stay with the person.
- Without `X-Orco-Act-As` (or without the `act_as` scope), the token reaches only
  `/api/integration/people`.

## Raise tickets from another system (`intake`)

A company system (a customer-request inbox, say) raises a ticket when something needs a team's work:

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"project": "ops", "external_ref": "REQ-1042", "title": "Customer: broken pallet on delivery",
       "description": "Photos in the inbox", "url": "https://inbox.example.com/requests/1042"}' \
  https://orco.example.com/api/integration/intake
```

- New requests wait in the project's *Needs review* list above the board. Nothing reaches the
  board until a person in the project accepts it (optionally assigning it) or dismisses it.
- `external_ref` is the request's id in your system: sending the same one again updates the waiting
  request, or the ticket it became (title, description, link), instead of making another.
- The ticket links back to your record (`source` on the ticket, and the first line of its
  description). Status and comments made in Orco stay.
- The token is stored only as a hash and sent as a bearer token over HTTPS; requests have no
  separate signature, since Orco never keeps a shared secret it could check one against.
