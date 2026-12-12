# One domain at a time

Attic keeps the things its User wants to remember about their life. Start a domain with the questions the User will ask again and the occasion when they can record enough to answer them. Give it its own vocabulary and rules. Keep one deployment, one User, one MCP server, and one database.

The home came first. Dining (issue 80) poses a different question: “What did I order here last time, and did I like it?” A single recap after dinner can answer it. Two Restaurants can share a name, while a Vendor is unique by name. A shared plate can have two Reviews. Treating it as an Item would put dinner in the inventory.

## Considered options

- A separate server for dining would repeat sign-in, storage, and the Change log. The User wants to ask the same client about both domains.
- A generic record with a bag of facts would leave the client to reconstruct who ordered a Dish, who only tasted it, and whose opinion it was. Keep those relationships explicit (ADR 0002).

## Consequences

- A dining record needs no Property, even when there is exactly one Current property. A move must not change the history of a meal.
- A Family member has the same identity across domains. Keep names and aliases on the Family member and stated food preferences under `data.dining`. Recording a Family member grants no access.
- Reuse the existing search, Documents, and atomic writes with undo (ADRs 0006, 0008, 0011). Share a rule across domains only when it means the same thing in both.
- Attic stores what the User reports. The client can recommend a Dish from past Reviews without turning a pattern it noticed into a stated preference.
