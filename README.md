# Rehbar validation workspace

This repository is an isolated, sanitized test workspace for validating selected Rehbar courier integration logic from The Pet Paradise Kashmir.

## Safety boundaries

- No production credentials, API tokens, customer data, order data, or database exports belong here.
- Tests use synthetic fixtures only.
- Tests must not call Rehbar or any other external service.
- This repository is separate from the private production application repository.
- Passing checks here does not make checks on PR #220 pass and does not authorize merging or deployment.

## Scope

The workspace will contain only the courier rate/serviceability parsing and related unit tests needed for isolated validation. It does not deploy anything.