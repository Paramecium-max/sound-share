import assert from 'node:assert/strict';
import test from 'node:test';
import lyrics from '../electron/soundflow-lyrics.cjs';
import { attachDesktopStage } from '../../soundflow-android/web/src/desktop-stage.mjs';

const { mergeReceiverTrack } = lyrics;
const lrc = '[00:01.00]第一句\n[00:03.00]第二句';

test('legacy MiPlay updates append lines without changing song or resetting progress', () => {
  const song = { title: '曲名', artist: '歌手', album: '曲名', position_ms: 12000, artwork: 'cover' };
  let { track } = mergeReceiverTrack({}, song, 'miplay');
  for (const [index, line] of ['第一句', '第二句', '第三句', '第四句'].entries()) {
    const result = mergeReceiverTrack(track, {
      title: line, artist: '曲名-歌手', album: index === 0 ? '曲名' : '',
      track_id: `metadata:${index}`, position_ms: 0,
    }, 'miplay');
    assert.equal(result.changed, false);
    track = result.track;
    assert.equal(track.title, '曲名');
    assert.equal(track.artist, '歌手');
    assert.equal(track.lyricLine, line);
    assert.equal(track.positionMs, 12000);
    assert.equal(track.artwork, 'cover');
  }
  const next = mergeReceiverTrack(track, { title: '另一首', artist: '歌手', album: '曲名' }, 'miplay');
  assert.equal(next.changed, true);
  assert.equal(next.track.lyricLine, '');
  assert.equal(next.track.positionMs, 0);
});

test('explicit lyrics and artwork survive same-song partial updates', () => {
  for (const protocol of ['miplay', 'dlna']) {
    const song = { track_id: 'song-a', title: '曲名', artist: '歌手', album: '专辑', lyrics: lrc, artwork: 'cover' };
    const { track } = mergeReceiverTrack({}, song, protocol);
    const result = mergeReceiverTrack(track, { lyric_line: '第二句', position_ms: 3000 }, protocol);
    assert.equal(result.changed, false);
    assert.equal(result.track.lyrics, lrc);
    assert.equal(result.track.artwork, 'cover');
    assert.equal(result.track.lyricLine, '第二句');
    assert.equal(result.track.positionMs, 3000);
    const next = mergeReceiverTrack(result.track, { ...song, track_id: 'song-b', lyrics: '' }, protocol);
    assert.equal(next.changed, true);
    assert.equal(next.track.lyrics, '');
  }
});

test('desktop stage clears history on track change, keeps it when full LRC arrives', (t) => {
  const element = { classList: { add() {} }, dataset: {}, querySelector() { return this; } };
  const previous = { document: globalThis.document, matchMedia: globalThis.matchMedia };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.document = {
    documentElement: element, getElementById: () => element, querySelector: () => element, querySelectorAll: () => [],
  };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  let onEvent;
  const lines = [];
  let full = 0;
  const stage = {
    setTrackHeader() {}, syncPosition() {}, setArtworkBase64() {},
    setFullLyrics() { full++; },
    pushRealtimeLine(text, reset) { lines.push(reset ? 'reset' : text); },
  };
  attachDesktopStage({ platform: 'win32', onHostEvent(handler) { onEvent = handler; } }, stage, { setSafeInsets() {} });
  for (const lyricLine of ['第一句', '第二句', '第三句', '第四句']) {
    onEvent({ type: 'track', data: { title: '曲名', revision: 1, lyricLine } });
  }
  onEvent({ type: 'track', data: { title: '曲名', revision: 1, lyrics: lrc } });
  assert.deepEqual(lines, ['reset', '第一句', '第二句', '第三句', '第四句']);
  assert.equal(full, 1);
  onEvent({ type: 'track', data: { title: '下一首', revision: 2 } });
  assert.equal(lines.at(-1), 'reset');
});
