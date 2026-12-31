# ADR-028: a task may not remove or switch off existing tests

- **Status:** accepted (2026-12-31)
- **Context:** every task may edit any test file, and only property tests were protected (ADR-026). A generator could delete or skip a test to turn its attempt green, with nobody watching.
- **Decision:** on every attempt the loop compares the task's start with its head. It fails the attempt, before the evaluator runs, if a test name present at the start is gone, or if skip, only or todo markers increased (`src/testguard.ts`). Moving a test between files is allowed. After pstack's TDD guardrails.
- **Consequences:** a requirement that really makes a test obsolete cannot remove it; the generator has to keep the name and change the assertions, or the task escalates. Gutted assertions and test-runner configuration that excludes files are not detected.
