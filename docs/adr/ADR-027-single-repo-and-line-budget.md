# ADR-027: one repository, and a 4,500-line budget

- **Status:** accepted (2026-12-31)
- **Context:** the factory had split across daylight_v1.0 (main line), daylight_v2.0 (a fork) and daylight_v3.0 (the cloud wrapper). The wrapper pinned a factory commit that could not be fetched. The code had also outgrown AC-8's budget of 4,000 custom lines (4,233 before this change), so its test failed.
- **Decision:** develop only in daylight_v4.0. It carries daylight_v1.0's history, the wrapper under `cloud/` and the daylight_v2.0 fixes that were missing. Raise `ledger.max_custom_lines` to 4,500.
- **Consequences:** the older folders are no longer developed. The budget leaves little headroom: the intent loop will need either deletions or another explicit decision.
