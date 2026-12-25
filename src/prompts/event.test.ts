/**
 * Tests for the trigger_event schema (time anchoring).
 *
 * Pins the invariant that the LLM is instructed to convert EVERY time
 * reference — explicit clock times AND time-of-day words like '晚上' /
 * 'tonight' — into a concrete HH:MM in scheduledStartTimeStr. Before this,
 * the field only accepted exact clock times, so '我晚上来找你' produced a
 * null time and the backend scheduled the event at the CURRENT moment
 * instead of the evening. Also pins classic-path safety: descriptions are
 * embedded inside double-quoted JSON hints, so they must never contain a
 * double quote themselves.
 */

import {
  EVENT_FIELDS,
  buildEventToolInputSchema,
  buildEventJsonSchemaString,
} from "./event.js";

const assert = {
  ok: (condition: any, msg?: string) => {
    if (!condition) throw new Error(msg || "Assertion failed: expected truthy value");
  },
};

function runTests() {
  let passed = 0;
  let failed = 0;

  const tests: { name: string; run: () => void }[] = [
    {
      name: "scheduledStartTimeStr teaches time-of-day estimation (zh + en anchors)",
      run: () => {
        const desc = EVENT_FIELDS.scheduledStartTimeStr.description;
        for (const anchor of ["晚上", "今晚", "tonight", "19:00", "下周六见"]) {
          assert.ok(desc.includes(anchor), `description must mention ${anchor}`);
        }
        assert.ok(
          /midnight/i.test(desc),
          "description must warn about the midnight default for date-only plans",
        );
        assert.ok(
          /Return null ONLY/i.test(desc),
          "description must keep the null case narrow",
        );
      },
    },
    {
      name: "scheduledDateStr supports date + time-of-day combinations",
      run: () => {
        const desc = EVENT_FIELDS.scheduledDateStr.description;
        assert.ok(desc.includes("明晚"), "description must mention a combined zh example");
        assert.ok(/tomorrow night/i.test(desc), "description must mention a combined en example");
      },
    },
    {
      name: "no field description contains a double quote (classic embedded JSON hint safety)",
      run: () => {
        for (const [name, field] of Object.entries(EVENT_FIELDS)) {
          assert.ok(
            !field.description.includes('"'),
            `${name} description must not contain a double quote`,
          );
        }
      },
    },
    {
      name: "both schema surfaces carry the time anchoring guidance",
      run: () => {
        const toolSchema = JSON.stringify(buildEventToolInputSchema());
        const classicHint = buildEventJsonSchemaString("Alice");
        for (const surface of [toolSchema, classicHint]) {
          assert.ok(surface.includes("晚上"), "surface must anchor zh time-of-day words");
          assert.ok(/tonight/.test(surface), "surface must anchor en time-of-day words");
        }
      },
    },
  ];

  for (const t of tests) {
    try {
      t.run();
      console.log(`✅ ${t.name}`);
      passed++;
    } catch (e: any) {
      console.error(`❌ ${t.name}`);
      console.error(`   ${e?.message ?? e}`);
      failed++;
    }
  }

  console.log(`\nTests completed: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error("Tests failed");
  }
}

runTests();
