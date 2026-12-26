import { stripVTControlCharacters } from "node:util";

/** The most letters of a run's output that a row keeps. */
const MOST = 4000;
/** Where the second output begins in what a row keeps. */
const SECOND = "--- stderr ---\n";

/** A text's end in at most `room` letters. Where something is cut, a line says how much, and the next one is whole when that costs little. */
function endOf(text: string, room: number): string {
  if (text.length <= room) return text;
  let end = text.slice(-(room - 40));
  const next = end.indexOf("\n") + 1;
  if (next > 0 && next < Math.min(200, end.length)) end = end.slice(next);
  return `[${text.length - end.length} letters cut]\n${end}`;
}

/**
 * What a row keeps of a run's two outputs: the end of each, so that 5,000 letters of warnings don't push out the sum that a
 * runner writes at the end of the other one. Half the room each, and what one doesn't need goes to the other.
 */
export function bothEnds(out: string, err: string): string {
  if (out === "" || err === "") return endOf(out + err, MOST);
  const between = `${out.endsWith("\n") ? "" : "\n"}${SECOND}`, room = MOST - between.length;
  const first = endOf(out, Math.max(Math.floor(room / 2), room - err.length));
  return first + between + endOf(err, room - first.length);
}

/** What a run counts: how tests ended, and the tests themselves. */
const COUNTED = "passed|passing|pass|failed|failing|fail|failures?|errors?|errored|skipped|skips?|pending|todo|ignored|flaky|cancelled|canceled|interrupted|success|did not run|tests?|examples?|specs?";
const NUMBER = String.raw`(?<![\w.])\d+(?:,\d{3})*`;
/** A number with what it counts: `3 failed`, `12 tests passed`, `Failures: 0`, `skipped=2`. */
const PAIR = new RegExp(String.raw`${NUMBER}%?\s+(?:tests?\s+)?(?:${COUNTED})\b|\b(?:${COUNTED}|test files|suites)\s*[:=]?\s*\d`, "gi");
/** The same at the start of a line, whatever is said behind it: `3 failed in the web part`. A test's name has its mark in front. */
const FIRST = new RegExp(String.raw`^[=#*]*\s*${NUMBER}\s+(?:tests?\s+)?(?:passed|passing|failed|failing|skipped|pending|flaky|did not run)\b`, "i");
/** A line that names its number of tests first of all, whatever follows: `Tests: 12, Assertions: 24, PHPUnit Deprecations: 1.`, and Dart's own way to count: `00:05 +412: All tests passed!`. */
const LABEL = /(?:^|[\s,])tests?\s*[:=]\s*\d|^\d+:\d\d \+\d+(?: ~\d+)?(?: -\d+)?: (?:All tests passed!|Some tests failed\.)$/i;
const NO_TESTS = /\bno tests?(?: files?| suites?)?(?: were)? (?:found|ran|run|to run|executed|collected|matched)\b|\[no test files\]/i;
/** The words a sum is made of. The name of a test or a line of a log has others in it. */
const WORDS = new Set(("passed passing pass failed failing fail failure failures error errors errored skipped skip skips pending todo ignored flaky cancelled canceled interrupted success succeeded expected did not run runs "
  + "deselected xfailed xpassed rerun reruns warning warnings measured filtered incomplete risky unexpected total completed executed ran done finished found occurred outside written updated obsolete "
  + "test tests subtest subtests case cases file files suite suites spec specs example examples doctest doctests assertion assertions snapshot snapshots summary result results type all no none ok in of out from with and after across "
  + "time duration ms s sec secs second seconds m min mins minute minutes h hour hours").split(" "));
/** The file of a test, which a runner names beside the count of that one file. */
const ONE_FILE = /\S\.(?:[cm]?[jt]sx?|py|rb|php|go|rs|java|kt|cs|swift|vue|svelte)\b/;

/** Whether a line says how many tests ran, failed or were left out: it is made of nothing but numbers and the words for that, or it counts more than one kind. */
function isSum(line: string): boolean {
  if (line.length > 300) return false;
  if (NO_TESTS.test(line) || FIRST.test(line) || LABEL.test(line)) return true;
  const plain = (text: string) => (text.toLowerCase().match(/[a-z_]+/g) ?? []).every((w) => WORDS.has(w));
  const pairs = line.match(PAIR)?.length ?? 0;
  if (pairs > 1 && !ONE_FILE.test(line)) return true;
  // `backend: 412 passed`, `[INFO] Tests run: 12`: what stands in front only says where.
  return (pairs === 1 || /\bno tests\b/i.test(line)) && (plain(line) || plain(line.replace(/^(?:\[\w+\]|.*:)\s+/, "")));
}

/** How many lines are quoted. A repository with many packages has a sum for each. */
const QUOTED = 12;
const FAILED = new RegExp(String.raw`${NUMBER}\s+(?:tests?\s+)?(?:failed|failing|fail|failures?|errors?)\b(?! as expected)|(?<!\bexpected(?:ly)?\s)\b(?:failed|fail|failures?|errors?)\s*[:=]?\s*\d+`, "gi");
/** Whether a sum counts a test that failed: `0 failed` doesn't, and neither does one that was expected to. */
const namesFailure = (line: string): boolean => (line.match(FAILED) ?? []).some((count) => /[1-9]/.test(count));

/**
 * The lines in which a run says how many tests ran, failed or were left out, word for word and in their order. Empty when
 * the output gives no such number. Of very many, those that name a failure stay, and the last line says how many are missing.
 */
export function countLines(out: string, err: string): string[] {
  const sums = [out, err].flatMap((text) => stripVTControlCharacters(text).split(/\r?\n|\r/)).map((l) => l.trim()).filter(isSum);
  if (sums.length <= QUOTED) return sums;
  const failed = [...sums.keys()].filter((i) => namesFailure(sums[i])).slice(-QUOTED), others = [...sums.keys()].filter((i) => !failed.includes(i));
  const kept = new Set([...failed, ...others.slice(others.length - (QUOTED - failed.length))]);
  return [...sums.filter((_, i) => kept.has(i)), `[${sums.length - kept.size} more lines like these]`];
}

/** The first of these lines that names failures, or null: a run that ended with 0 can hide them behind a pipe. */
export const hiddenFailures = (sums: string[]): string | null => sums.find(namesFailure) ?? null;
