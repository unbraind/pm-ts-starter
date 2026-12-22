/** Give the reporter a turn before each synchronous compiler case starts. */
import { beforeEach } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

beforeEach(() => nextTurn());
