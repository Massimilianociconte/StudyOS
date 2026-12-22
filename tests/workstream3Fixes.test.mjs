import test from "node:test";
import assert from "node:assert/strict";
import { defaultTimer, advanceTimerState, finishedSession, startTimerState, startCountdownState, toggleTimerState } from "../src/lib/studyTimer.ts";
import { taskElapsedSeconds } from "../src/lib/taskTimer.ts";
import { verifyPassphrase, makePassphraseVerifier, encryptString } from "../src/lib/crypto.ts";
import { readBackupEnvelope, snapshotFromBackup } from "../src/lib/backup.ts";
import { isLocalResetMetaKey } from "../src/lib/persistence.ts";
import { PROFILE_STORAGE_KEYS } from "../src/lib/deviceStorage.ts";
import { mergeSharedSnapshot } from "../src/lib/groups.ts";
import { resolveTimerDurations } from "../src/lib/timerPrefs.ts";
import { useStudyStore } from "../src/store/useStudyStore.ts";
import { defaultSettings } from "../src/data/defaults.ts";

const MIN = 60_000;
const DEFAULTS = resolveTimerDurations();

test("timer: studyos-timer-cloud-user is cleared by clearProfileStorage", () => {
  assert.ok(PROFILE_STORAGE_KEYS.includes("studyos-timer-cloud-user"));
});

test("timer: backward clock skew never produces start > end in advanceTimerState or finishedSession", () => {
  const futureStart = 10_000_000;
  const expiredPomodoro = { ...startTimerState("pomodoro", futureStart, { sessionId: "s_skew" }), endsAt: futureStart - 60_000 };
  const advanced = advanceTimerState(expiredPomodoro, futureStart, DEFAULTS);
  assert.ok(advanced.finishedBlock);
  assert.ok(advanced.finishedBlock.start <= advanced.finishedBlock.end);

  const runningStopwatch = {
    ...defaultTimer("pomodoro", { kind: "stopwatch" }),
    running: true,
    startedAt: futureStart,
    runningSince: futureStart,
    accumulatedSeconds: 120
  };
  const block = finishedSession(runningStopwatch, futureStart - 5 * MIN);
  assert.ok(block);
  assert.ok(block.start <= block.end);
});

test("timer: toggleTimerState settles expired running countdown instead of pausing at 00:00", () => {
  const t0 = 1_000_000;
  const countdown = startCountdownState(t0, { minutes: 10 });
  const toggled = toggleTimerState(countdown, t0 + 15 * MIN);
  assert.equal(toggled.running, false);
  assert.equal(toggled.ended, true);
  assert.equal(toggled.remainingSeconds, 0);
  assert.equal(toggled.pausedAt, t0 + 10 * MIN);
});

test("timer: toggleStudyTimer settles expired running Pomodoro before toggling", () => {
  const now = Date.now();
  const expired = {
    ...startTimerState("pomodoro", now - 26 * MIN, { sessionId: "session_exp_toggle" }),
    endsAt: now - 1 * MIN,
    changedAt: now - 26 * MIN
  };
  useStudyStore.setState({ loading: false, locked: false, sessions: [], subjects: [], preferences: [], timer: expired, timerReview: false });
  useStudyStore.getState().toggleStudyTimer();
  assert.ok(useStudyStore.getState().sessions.some((s) => s.id === "session_exp_toggle"));
  assert.equal(useStudyStore.getState().timer.phase, "short");
});

test("taskTimer: backward clock skew never subtracts from base accumulated seconds", () => {
  const future = new Date(Date.now() + 10 * MIN).toISOString();
  const task = { status: "doing", timerStartedAt: future, timerAccumulatedSeconds: 300 };
  assert.equal(taskElapsedSeconds(task, new Date(Date.now())), 300);
});

test("crypto: verifyPassphrase handles constant-time comparison and invalid base64 safely", async () => {
  const { salt, hash } = await makePassphraseVerifier("correct-horse");
  assert.equal(await verifyPassphrase("correct-horse", salt, hash), true);
  assert.equal(await verifyPassphrase("wrong-horse", salt, hash), false);
  assert.equal(await verifyPassphrase("correct-horse", salt, ""), false);
  assert.equal(await verifyPassphrase("correct-horse", salt, "not-base64!!!"), false);
});

test("backup: rejects invalid crypto algorithm, kdf, fields, or out-of-bounds iterations", async () => {
  const validCrypto = await encryptString(JSON.stringify({ tasks: [] }), "password");
  const badRecords = [
    { ...validCrypto, algorithm: "AES-CBC" },
    { ...validCrypto, kdf: "scrypt" },
    { ...validCrypto, salt: "" },
    { ...validCrypto, iv: 123 },
    { ...validCrypto, payload: null },
    { ...validCrypto, iterations: 1_000 },
    { ...validCrypto, iterations: 10_000_000 },
    { ...validCrypto, iterations: 250_000.5 }
  ];
  for (const crypto of badRecords) {
    const envelope = { format: "studyos.backup", version: 1, scope: "tasks", exportedAt: "x", encrypted: true, crypto };
    await assert.rejects(snapshotFromBackup(envelope, "password"), /Backup cifrato non valido/);
    const fakeFile = { text: async () => JSON.stringify(envelope) };
    await assert.rejects(readBackupEnvelope(fakeFile), /Backup cifrato non valido/);
  }
});

test("backup: ignores prototype properties when checking collections", async () => {
  const envelope = { format: "studyos.backup", version: 1, encrypted: false, data: Object.create({ tasks: [{ id: "evil" }] }) };
  await assert.rejects(snapshotFromBackup(envelope), /Backup incompleto/);
});

test("persistence: LOCAL_RESET_META_PREFIXES clears cloud:merged:* and cloud:switchAsked", () => {
  assert.equal(isLocalResetMetaKey("cloud:merged:user-1"), true);
  assert.equal(isLocalResetMetaKey("cloud:switchAsked"), true);
  assert.equal(isLocalResetMetaKey("cloud:boundUser"), false);
});

test("groups: unsorted local and server members with identical data do not trigger +1ms bump", () => {
  const m1 = { userId: "alice", displayName: "Alice", role: "owner", joinedAt: "2026-10-01T10:00:00.000Z" };
  const m2 = { userId: "bob", displayName: "Bob", role: "member", joinedAt: "2026-10-02T10:00:00.000Z" };
  const localGroup = {
    id: "g1",
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt: "2026-10-06T10:00:00.000Z",
    sharedAt: "2026-10-06T10:00:00.000Z",
    archived: false,
    tags: [],
    name: "Bio",
    description: "",
    ownerId: "alice",
    ownerDisplayName: "Alice",
    inviteCode: "GRP-AB12-CD34",
    members: [m2, m1]
  };
  const remoteGroup = { ...localGroup, members: [{ joinedAt: m1.joinedAt, role: m1.role, displayName: m1.displayName, userId: m1.userId, email: undefined }, m2] };
  const merged = mergeSharedSnapshot(
    { groups: [localGroup], invites: [], resources: [], activities: [] },
    { groups: [remoteGroup], invites: [], resources: [], activities: [] },
    "alice",
    ["g1"]
  );
  assert.equal(merged.groups[0], localGroup);
});

test("store: updateSettings validates density, initialView, themeMode, and palette", async () => {
  const base = { ...defaultSettings(), themeMode: "dark", palette: "aurora", density: "comfortable", initialView: "dashboard" };
  useStudyStore.setState({ settings: base, loading: false, locked: false });
  await useStudyStore.getState().updateSettings({
    density: "huge",
    initialView: "nonexistent",
    themeMode: "neon",
    palette: "rainbow"
  });
  const after = useStudyStore.getState().settings;
  assert.equal(after.density, "comfortable");
  assert.equal(after.initialView, "dashboard");
  assert.equal(after.themeMode, "dark");
  assert.equal(after.palette, "aurora");
});
