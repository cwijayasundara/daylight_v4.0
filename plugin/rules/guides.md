# Daylight guides (computed guidance for generators)

- **TDD**: strict red -> green -> refactor. Write a failing test tagged with its AC id first, implement the minimum to turn it green, then refactor with tests green.
- **SOLID**: depend on abstractions at module seams; extend by adding, not editing; keep interfaces small.
- **SRP**: one reason to change per function/module; keep functions short (complexity limit in daylight.yaml).
- Keep context minimal; stay in the task's declared paths.
- **Cloud apps**: When daylight.yaml sets runtime: cloud, the app is one container built from the root Dockerfile, listens on $PORT (default 8080), and the smoke script reads its target from $BASE_URL. docker-compose.yml has exactly one service and is only used for the pre-merge check.
