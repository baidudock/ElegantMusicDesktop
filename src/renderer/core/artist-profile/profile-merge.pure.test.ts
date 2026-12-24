import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    cleanWikiText,
    earliestDate,
    hasSongProfileData,
    mergeArtistProfile,
    mergeSongProfile,
    parseCount,
    parseYear,
    yearFromDate,
} from "./profile-merge.pure.ts";

describe("工具函数", () => {
    it("cleanWikiText 去 HTML 与 Last.fm 尾巴", () => {
        assert.equal(
            cleanWikiText("<p>Coldplay 是英国乐队。</p> Read more on Last.fm"),
            "Coldplay 是英国乐队。",
        );
        assert.equal(cleanWikiText(""), "");
    });

    it("earliestDate 取最早日期，过滤非法", () => {
        assert.equal(earliestDate(["2003-07-22", "2001", "bad"]), "2001");
        assert.equal(earliestDate([]), "");
    });

    it("yearFromDate 取年份", () => {
        assert.equal(yearFromDate("2001"), 2001);
        assert.equal(yearFromDate("2003-07-22"), 2003);
        assert.equal(yearFromDate(""), undefined);
    });

    it("parseYear 接受四位数字字符串", () => {
        assert.equal(parseYear("1996"), 1996);
        assert.equal(parseYear(""), undefined);
        assert.equal(parseYear("abc"), undefined);
    });

    it("parseCount 解析字符串与数字", () => {
        assert.equal(parseCount("12,345"), 12345);
        assert.equal(parseCount(678), 678);
        assert.equal(parseCount("abc"), undefined);
    });
});

describe("mergeArtistProfile：三源合并与裁决", () => {
    it("年份优先 MusicBrainz，其次 TheAudioDB", () => {
        const fromMb = mergeArtistProfile({
            mb: { id: "a1", name: "Coldplay", formedYear: 1996 },
            theaudiodb: { strArtist: "Coldplay", intFormedYear: "1997" },
        });
        assert.equal(fromMb.formedYear?.value, 1996);
        assert.equal(fromMb.formedYear?.source, "musicbrainz");

        const fromAdb = mergeArtistProfile({
            theaudiodb: { strArtist: "Coldplay", intFormedYear: "1997" },
        });
        assert.equal(fromAdb.formedYear?.value, 1997);
        assert.equal(fromAdb.formedYear?.source, "theaudiodb");
    });

    it("传记优先 TheAudioDB 中文，其次 Last.fm", () => {
        const cn = mergeArtistProfile({
            theaudiodb: { strArtist: "Coldplay", strBiographyCN: "酷玩是英国乐队" },
            lastfm: { name: "Coldplay", bio: { summary: "Coldplay is a band" } },
        });
        assert.equal(cn.bio?.value, "酷玩是英国乐队");
        assert.equal(cn.bio?.source, "theaudiodb");

        // TheAudioDB 的中文传记常为繁体，合并层应转成简体
        const traditional = mergeArtistProfile({
            theaudiodb: { strArtist: "Coldplay", strBiographyCN: "美國鄉村音樂樂團" },
        });
        assert.equal(traditional.bio?.value, "美国乡村音乐乐团");

        const lfmOnly = mergeArtistProfile({
            lastfm: { name: "Coldplay", bio: { summary: "Coldplay is a band. Read more on Last.fm" } },
        });
        assert.equal(lfmOnly.bio?.value, "Coldplay is a band.");
        assert.equal(lfmOnly.bio?.source, "lastfm");
    });

    it("图片仅取 TheAudioDB，并标注来源", () => {
        const profile = mergeArtistProfile({
            theaudiodb: {
                strArtist: "Coldplay",
                strArtistFanart: "http://img/fanart.jpg",
                strArtistThumb: "http://img/thumb.jpg",
            },
        });
        assert.equal(profile.images.length, 2);
        assert.ok(profile.images.every((i) => i.source === "theaudiodb"));
    });

    it("流派与标签合并去重", () => {
        const profile = mergeArtistProfile({
            mb: { genres: [{ name: "Rock" }] },
            theaudiodb: { strArtist: "Coldplay", strStyle: "Rock/Pop", strGenre: "Alternative Rock" },
            lastfm: { name: "Coldplay", tags: { tag: [{ name: "rock" }, { name: "pop" }] } },
        });
        const names = profile.genres.map((g) => g.value.toLowerCase());
        assert.ok(names.includes("rock"));
        assert.ok(names.includes("rock/pop"));
        // rock 去重：不能出现两个仅大小写不同的 rock
        assert.equal(names.filter((n) => n === "rock").length, 1);
    });

    it("相似艺人、统计、可用性", () => {
        const profile = mergeArtistProfile({
            lastfm: {
                name: "Coldplay",
                mbid: "lfm-mbid",
                stats: { listeners: "1000", playcount: "5000" },
                similar: { artist: [{ name: "Oasis", mbid: "o1" }] },
            },
        });
        assert.equal(profile.artistMbid, "lfm-mbid");
        assert.equal(profile.listeners?.value, 1000);
        assert.equal(profile.playcount?.value, 5000);
        assert.equal(profile.similar[0].name, "Oasis");
        assert.equal(profile.availability.lastfm, true);
        assert.equal(profile.availability.musicbrainz, false);
        assert.equal(profile.availability.theaudiodb, false);
    });
});

describe("mergeSongProfile：三源合并与裁决", () => {
    it("年份取 MusicBrainz 最早发行日期；背景取 annotation", () => {
        const profile = mergeSongProfile({
            mb: {
                id: "rec1",
                title: "Yellow",
                "artist-credit": [{ name: "Coldplay", artist: { id: "a1" } }],
                releases: [{ date: "2000-07-10" }, { date: "2000" }],
                annotation: "这是注解",
                genres: [{ name: "Rock" }],
                writers: ["Chris Martin"],
            },
        });
        assert.equal(profile.recordingMbid, "rec1");
        assert.equal(profile.artist, "Coldplay");
        assert.equal(profile.artistMbid, "a1");
        assert.equal(profile.year?.value, 2000);
        assert.equal(profile.releaseDate?.value, "2000");
        assert.equal(profile.background?.value, "这是注解");
        assert.equal(profile.background?.source, "musicbrainz");
        assert.equal(profile.writers[0].value, "Chris Martin");
    });

    it("背景回退 Last.fm wiki", () => {
        const profile = mergeSongProfile({
            lastfm: {
                name: "Yellow",
                wiki: { summary: "Song about...<br/> Read more on Last.fm" },
            },
        });
        assert.equal(profile.background?.source, "lastfm");
        assert.ok(!profile.background?.value.includes("<br"));
    });

    it("标题/歌手回退 TheAudioDB 与 Last.fm", () => {
        const profile = mergeSongProfile({
            theaudiodb: { strTrack: "Yellow", strArtist: "Coldplay" },
        });
        assert.equal(profile.title, "Yellow");
        assert.equal(profile.artist, "Coldplay");
        assert.equal(profile.availability.theaudiodb, true);
    });

    it("获奖记录恒为不可用并带说明（不伪造）", () => {
        const profile = mergeSongProfile({ mb: { id: "x", title: "T" } });
        assert.equal(profile.awards.available, false);
        assert.ok(profile.awards.note.length > 0);
    });

    it("hasSongProfileData：空档案判 false，任一源命中判 true", () => {
        assert.equal(hasSongProfileData(null), false);
        assert.equal(hasSongProfileData(mergeSongProfile({})), false);
        assert.equal(
            hasSongProfileData(
                mergeSongProfile({ itunes: { trackName: "Fix You", artistName: "Coldplay" } }),
            ),
            true,
        );
        assert.equal(
            hasSongProfileData(
                mergeSongProfile({ lastfm: { name: "Fix You", wiki: { summary: "背景" } } }),
            ),
            true,
        );
    });
});
