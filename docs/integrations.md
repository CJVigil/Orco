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
