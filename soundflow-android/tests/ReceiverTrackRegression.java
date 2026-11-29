package io.soundflow.receiver;

import org.json.JSONObject;

public final class ReceiverTrackRegression {
    public static void main(String[] args) throws Exception {
        MiPlayTrack track = new MiPlayTrack(new JSONObject()
                .put("title", "曲名").put("artist", "歌手").put("album", "曲名"), null);
        for (String line : new String[]{"第一句", "第二句", "第三句", "第四句"}) {
            MiPlayTrack next = new MiPlayTrack(new JSONObject()
                    .put("title", line).put("artist", "曲名-歌手"), track);
            if (!next.sameSong(track) || !"曲名".equals(next.album)) {
                throw new AssertionError("Missing album must not turn this lyric into a new track");
            }
            track = next;
        }
        MiPlayTrack other = new MiPlayTrack(new JSONObject()
                .put("title", "下一首").put("artist", "歌手").put("album", "曲名"), track);
        if (other.sameSong(track)) throw new AssertionError("A true track change must still be recognized");
        System.out.println("[PASS] MiPlay legacy lyrics with omitted album");
    }
}
