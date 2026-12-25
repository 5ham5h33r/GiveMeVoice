import assert from "node:assert/strict";
import { test } from "node:test";
import { PlaybackTracker } from "../lib/playback.js";

const audio = (ms) => Buffer.alloc(ms * 8).toString("base64");

test("an interruption reports only what was heard", () => {
  const playback = new PlaybackTracker();
  const first = playback.sent("reply", 0, audio(300));
  playback.sent("reply", 0, audio(500));
  playback.heard(first);
  assert.deepEqual(playback.interrupt(), [{ itemId: "reply", contentIndex: 0, heardMs: 300 }]);
  assert.equal(playback.isPlaying, false);
});

test("nothing is playing once every chunk has been heard", () => {
  const playback = new PlaybackTracker();
  const marks = [playback.sent("reply", 0, audio(100)), playback.sent("reply", 0, audio(100))];
  marks.forEach((mark) => playback.heard(mark));
  assert.equal(playback.isPlaying, false);
  assert.deepEqual(playback.interrupt(), []);
});

test("counting carries on when more of the same reply arrives after a pause", () => {
  const playback = new PlaybackTracker();
  playback.heard(playback.sent("reply", 0, audio(400)));
  playback.sent("reply", 0, audio(900));
  assert.equal(playback.interrupt()[0].heardMs, 400);
});

test("a queued second reply is cut to zero", () => {
  const playback = new PlaybackTracker();
  playback.sent("one", 0, audio(100));
  playback.sent("two", 0, audio(100));
  assert.deepEqual(playback.interrupt().map((i) => [i.itemId, i.heardMs]), [["one", 0], ["two", 0]]);
});

test("marks from audio that was already cleared are ignored", () => {
  const playback = new PlaybackTracker();
  const old = playback.sent("old", 0, audio(100));
  playback.interrupt();
  playback.sent("new", 0, audio(100));
  playback.heard(old);
  assert.equal(playback.isPlaying, true);
});
