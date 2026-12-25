import { expect, test } from "bun:test";
import { makeSerial } from "../src/serial.ts";

test("tasks run one at a time in call order, and one that fails stops nobody else", async () => {
  const serial = makeSerial();
  const seen: string[] = [];
  const task = (name: string, ms: number) => async () => {
    seen.push(`${name} starts`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    seen.push(`${name} ends`);
    if (name === "b") throw new Error("b failed");
    return name;
  };
  const results = await Promise.allSettled([serial(task("a", 5)), serial(task("b", 1)), serial(task("c", 0))]);
  expect(seen).toEqual(["a starts", "a ends", "b starts", "b ends", "c starts", "c ends"]);
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
});
