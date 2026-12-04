> Write unit tests for queue module for all cases.

> Write integration tests for interaction between core -> repository <-> queue. Create 'test' script in makefile which runs services and run integration tests.

> Implement E2EE test for happy path

> Add striker to dependencies, and set up mutation testing. After that, run mutation testing, and give me report about survived mutants (gaps / equivalent / acceptable)

> Add stryker to dependencies, and set up mutation testing. After that, run mutation testing, and give me report about survived mutants (gaps / equivalent / acceptable)

> In the `api` module tests, mutation testing revealed that removing the `Authorization` header redaction logic leaves all tests green. 

Inspect the HTTP middleware, logger, and error serialization tests in `api`, and strengthen them with explicit assertions:
- Verify that the `Authorization` header value is masked as `[REDACTED]` (and raw bearer tokens/credentials never appear) in both request/error logs and serialized error payloads.
- Test case-insensitive header matching (e.g., `authorization` and `Authorization`).
- Ensure the test fails if the redaction step is bypassed or removed.

> In the `core` and `queue` unit tests, boundary mutations on retry limits (such as changing `<` to `<=` on `maxRetries`) survived.

Locate the retry policy and job lifecycle unit tests in `core` and `queue`, and add explicit boundary test cases:
- Test `attempts = maxRetries - 1`: assert that another retry is scheduled with the expected backoff and the status does not become `failed`.
- Test `attempts = maxRetries` (exact threshold): assert that retries stop immediately and the entity/job transitions strictly to the terminal `failed` state.
- Test `attempts > maxRetries`: ensure no duplicate retries are enqueued once in a terminal state.

> In the `core` and `queue` unit tests, boundary mutations on retry limits (such as changing `<` to `<=` on `maxRetries`) survived.

Locate the retry policy and job lifecycle unit tests in `core` and `queue`, and add explicit boundary test cases:
- Test `attempts = maxRetries - 1`: assert that another retry is scheduled with the expected backoff and the status does not become `failed`.
- Test `attempts = maxRetries` (exact threshold): assert that retries stop immediately and the entity/job transitions strictly to the terminal `failed` state.
- Test `attempts > maxRetries`: ensure no duplicate retries are enqueued once in a terminal state.

> Mutation testing found surviving mutants in `api` and in-memory `repositories` due to weak error assertions, untested invalid business-process IDs, and loose status transition checks.

Update the unit tests in `api` and `repositories` to close these gaps:
1. **Error Payloads (`api`):** Replace status-only checks (`400`/`422`) with assertions verifying the exact error response body structure, error codes, and validation messages.
2. **Invalid Business-Process IDs (`api` / `core`):** Add negative test cases passing malformed, empty, or unknown business-process IDs and assert they are explicitly rejected with the expected validation/not-found error.
3. **Repository Status Transitions (`repositories`):** Add tests covering both allowed state transitions and forbidden/out-of-order transitions (e.g., updating an already terminal record), asserting that invalid transitions fail and leave the stored state unchanged.
