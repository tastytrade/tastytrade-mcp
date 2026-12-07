/**
 * The Node test environment, run in a time zone that is not UTC.
 *
 * CI and the local gate run in UTC, where reading a zone-less time in the
 * process's own zone gives the same answer as reading it as UTC, so a test
 * there cannot tell the two apart. A test file that names this environment
 * runs at UTC+05:30 instead.
 *
 * TZ is set on the worker's own environment because a test's process.env is a
 * copy that never reaches the clock. It is put back when the file finishes.
 */
import { TestEnvironment } from "jest-environment-node";

const TEST_TIME_ZONE = "Asia/Kolkata";

export default class NonUtcEnvironment extends TestEnvironment {
  #priorTz;

  async setup() {
    this.#priorTz = process.env.TZ;
    process.env.TZ = TEST_TIME_ZONE;
    await super.setup();
  }

  async teardown() {
    if (this.#priorTz === undefined) delete process.env.TZ;
    else process.env.TZ = this.#priorTz;
    await super.teardown();
  }
}
