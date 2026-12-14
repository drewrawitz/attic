# Qualify names that mean different things across domains

Use the shortest name that tells a client what it is reading or saving across all of Attic (ADR 0017). A Visit in a meal recap is different from a service visit. A Project belongs to a Property, but Work can be a repair to a Belonging away from any Property (ADR 0010).

Use snake_case for SQL, usually a plural noun. Qualify a broad noun with its domain or the record it belongs to. Link tables follow their parent, as in `dining_orders` and `dining_order_members`. For tools, put the verb first and qualify the object when needed. `save_item_category` says what a Category classifies. `work` and `log_work` still cover both kinds of Work. Keep the glossary terms in conversation.

## Consequences

- [Migration 0013](../../migrations/0013_qualified_names.sql) renames tables in place. Record types, columns, link keys and tool inputs and results stay the same. Undo can read the original snapshots (ADR 0011).
- Retire the old names together. Alias views and duplicate tools would leave clients choosing between two names for the same thing. Refresh tool discovery and `get_schema` and update saved SQL.
- Keep the tool name each Change recorded. Only retry lookup treats a former name as its replacement, and the checked input must still match.
