import assert from "node:assert/strict";
import test from "node:test";
import { createOpenRouterRouteCircuit } from "../../src/sse/handlers/openRouterRouteCircuit";

test("opens per route after three startup timeouts, with a single recovery probe", () => {
  let now = 100;
  const circuit = createOpenRouterRouteCircuit(() => now);
  const route = "main/vendor/model";
  const late = circuit.begin(route)!;
  circuit.begin(route)!("timeout");
  circuit.begin(route)!("neutral");
  circuit.begin(route)!("timeout");
  circuit.begin(route)!("timeout");
  assert.equal(circuit.begin(route), null);

  late("progress");
  assert.equal(circuit.begin(route), null);
  assert.ok(circuit.begin("main/vendor/other"));

  now += 30_000;
  const probe = circuit.begin(route)!;
  assert.equal(circuit.begin(route), null);
  probe("neutral");

  circuit.begin(route)!("timeout");
  assert.equal(circuit.begin(route), null);
  now += 30_000;
  circuit.begin(route)!("progress");
  assert.ok(circuit.begin(route));
});
