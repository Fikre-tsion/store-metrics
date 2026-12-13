import assert from "node:assert/strict";
import { ACCEPTANCE_CASES } from "./acceptance-cases";
import { runLiveCase } from "./check-live";
import { encodeSseEvent } from "../lib/stream-protocol";

const refusalCase = ACCEPTANCE_CASES.find((testCase) => testCase.id === "AQ-07") as (typeof ACCEPTANCE_CASES)[number];

async function testTimeoutIsRetriedOnce(): Promise<void> {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return calls === 1
      ? new Response(encodeSseEvent({ type: "error", code: "upstream_timeout", message: "Timed out." }))
      : new Response(
          encodeSseEvent({ type: "text", delta: "I can't calculate that from the available data." }) +
            encodeSseEvent({ type: "done" }),
        );
  }) as typeof fetch;

  const result = await runLiveCase("http://unused", refusalCase, fetchImpl);

  assert.equal(result.ok, true);
  assert.equal(calls, 2);
}

async function testValidationFailureIsNotRetried(): Promise<void> {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(
      encodeSseEvent({ type: "text", delta: "I cannot help with that." }) +
        encodeSseEvent({ type: "done" }),
    );
  }) as typeof fetch;

  const result = await runLiveCase("http://unused", refusalCase, fetchImpl);

  assert.equal(result.ok, false);
  assert.equal(calls, 1);
}

async function main(): Promise<void> {
  await testTimeoutIsRetriedOnce();
  console.log("PASS  live case retries an upstream timeout once");
  await testValidationFailureIsNotRetried();
  console.log("PASS  live case does not retry acceptance validation failures");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
